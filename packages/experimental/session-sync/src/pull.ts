/**
 * The pull pass: brings sessions that exist on the remote to this device.
 *
 * Per session, comparing the local log with the remote manifest gives one of: absent locally (import), identical
 * (nothing), behind the remote (append the missing events), ahead of the remote (the push side uploads them), or
 * diverged (the remote history is imported as a new session, so neither history is lost or overwritten).
 *
 * @module @deepseek-ai/dsh-session-sync/pull
 */

import type { SessionPersistence, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import z from 'zod'
import { equivalentEvents, eventHash } from './canonical.ts'
import { decodeManifest, decodeSegment, manifestPath, SESSIONS_ROOT } from './layout.ts'
import type { ManifestSegment, SessionManifest } from './layout.ts'
import type { SyncRemote } from './remote.ts'

/** What a pull writes locally; the application supplies it so imported sessions reach the same places as new ones. */
export interface SessionImporter {
  /**
   * Store a session that does not exist locally.
   * @param header - the validated header.
   * @param events - the complete log, seq 0 to the end.
   */
  create(header: SessionHeader, events: readonly SessionEvent[]): Promise<void>
  /**
   * Append events to an existing session.
   * @param id - the session.
   * @param events - contiguous events continuing the local log.
   * @returns `false` when another process holds the session for writing and nothing was appended.
   */
  append(id: SessionId, events: readonly SessionEvent[]): Promise<boolean>
}

/** What happened to one remote session in a pull. */
export type PullOutcome =
  | { readonly id: string; readonly status: 'imported'; readonly events: number }
  | { readonly id: string; readonly status: 'updated'; readonly events: number }
  | { readonly id: string; readonly status: 'unchanged' }
  | { readonly id: string; readonly status: 'ahead' }
  | { readonly id: string; readonly status: 'forked'; readonly forkId: string; readonly events: number }
  | { readonly id: string; readonly status: 'busy' }
  | { readonly id: string; readonly status: 'unsupported'; readonly reason: string }
  | { readonly id: string; readonly status: 'failed'; readonly message: string }

/** The result of one pull pass. */
export interface PullReport {
  /** Outcome per remote session. */
  readonly sessions: readonly PullOutcome[]
  /** Events written locally. */
  readonly events: number
}

/** The dependencies of a puller. */
export interface PullerOptions {
  /** Local durable sessions. */
  readonly persistence: SessionPersistence
  /** Where the segments are. */
  readonly remote: SyncRemote
  /** Local writes. */
  readonly importer: SessionImporter
}

const headerSchema = z.object({
  version: z.literal(SESSION_FORMAT_VERSION),
  id: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  cwd: z.string().optional(),
  parentSession: z.string().optional(),
  isSeeded: z.literal(false),
  origin: z.enum(['subagent', 'side']).optional(),
  delegationDepth: z.number().int().nonnegative().optional(),
  agentPreset: z.string().optional(),
})

/** Page size when counting the events of a local log. */
const COUNT_PAGE = 2000

/**
 * Derive the id a diverged remote history is imported under: stable, so repeated pulls find the earlier fork.
 * @param id - the shared session id.
 * @param manifest - the remote manifest.
 * @returns the fork id.
 */
export function forkId(id: string, manifest: SessionManifest): string {
  return `${id}-${manifest.writer.slice(0, 8)}`
}

/** How a local log relates to the remote manifest. */
type Comparison =
  | { readonly kind: 'same' | 'ahead' | 'diverged' }
  | { readonly kind: 'behind'; readonly missing: readonly SessionEvent[] }

/** Downloads sessions from a remote store. */
export class SessionPuller {
  constructor(private readonly options: PullerOptions) {}

  /**
   * Run one pull pass over every session on the remote.
   * @param signal - cancellation.
   * @returns the report.
   */
  async pullOnce(signal?: AbortSignal): Promise<PullReport> {
    const { persistence, remote } = this.options
    await persistence.flush()
    const snapshots = await persistence.list(signal === undefined ? undefined : { signal })
    const local = new Map(snapshots.map(snapshot => [snapshot.header.id as string, snapshot]))
    const outcomes: PullOutcome[] = []
    let events = 0
    for (const directory of await remote.listChildren(SESSIONS_ROOT, signal)) {
      const outcome = await this.settle(safeDecode(directory), local, signal)
      outcomes.push(outcome)
      if (outcome.status === 'imported' || outcome.status === 'updated' || outcome.status === 'forked') events += outcome.events
    }
    return { sessions: outcomes, events }
  }

  /**
   * Pull one session.
   * @param id - the session id.
   * @param signal - cancellation.
   * @returns the outcome, which is `failed` for an error other than cancellation.
   */
  async pullOne(id: string, signal?: AbortSignal): Promise<PullOutcome> {
    const snapshots = await this.options.persistence.list(signal === undefined ? undefined : { signal })
    const local = new Map(snapshots.map(snapshot => [snapshot.header.id as string, snapshot]))
    return await this.settle(id, local, signal)
  }

  /** Pull one session, turning every failure except cancellation into a `failed` outcome. */
  private async settle(
    id: string, local: ReadonlyMap<string, SessionPersistenceSnapshot>, signal?: AbortSignal,
  ): Promise<PullOutcome> {
    try {
      return await this.pullSession(id, local, signal)
    } catch (error) {
      if (signal?.aborted === true) throw error
      return { id, status: 'failed', message: error instanceof Error ? error.message : String(error) }
    }
  }

  private async pullSession(
    id: string, local: ReadonlyMap<string, SessionPersistenceSnapshot>, signal?: AbortSignal,
  ): Promise<PullOutcome> {
    const { remote } = this.options
    const bytes = await remote.read(manifestPath(id), signal)
    if (bytes === undefined) return { id, status: 'failed', message: 'the remote directory has no manifest' }
    const manifest = decodeManifest(bytes)
    if (manifest === undefined) return { id, status: 'unsupported', reason: 'the manifest is not readable by this version' }
    if (manifest.inheritedEventCount > 0) {
      return { id, status: 'unsupported', reason: 'a session with an inherited prefix cannot be imported yet' }
    }
    const parsed = headerSchema.safeParse(manifest.header)
    if (!parsed.success) return { id, status: 'unsupported', reason: 'the session header is not supported by this version' }
    const fields = parsed.data
    const header: SessionHeader = {
      version: fields.version,
      id: brandString<SessionId>(fields.id),
      createdAt: fields.createdAt,
      isSeeded: false,
      ...(fields.cwd === undefined ? {} : { cwd: fields.cwd }),
      ...(fields.parentSession === undefined ? {} : { parentSession: brandString<SessionId>(fields.parentSession) }),
      ...(fields.origin === undefined ? {} : { origin: fields.origin }),
      ...(fields.delegationDepth === undefined ? {} : { delegationDepth: fields.delegationDepth }),
      ...(fields.agentPreset === undefined ? {} : { agentPreset: fields.agentPreset }),
    }
    if (manifest.eventCount === 0) return { id, status: 'unchanged' }
    const snapshot = local.get(id)
    if (snapshot === undefined) {
      const events = await this.download(manifest, 0, signal)
      await this.options.importer.create(header, events)
      return { id, status: 'imported', events: events.length }
    }
    return await this.reconcile(id, header, manifest, snapshot, local, signal)
  }

  private async reconcile(
    id: string, header: SessionHeader, manifest: SessionManifest, snapshot: SessionPersistenceSnapshot,
    local: ReadonlyMap<string, SessionPersistenceSnapshot>, signal?: AbortSignal,
  ): Promise<PullOutcome> {
    const comparison = await this.compare(header, manifest, snapshot, signal)
    if (comparison.kind === 'behind') {
      const appended = await this.options.importer.append(header.id, comparison.missing)
      return appended ? { id, status: 'updated', events: comparison.missing.length } : { id, status: 'busy' }
    }
    if (comparison.kind === 'diverged') return await this.fork(id, header, manifest, local, signal)
    return { id, status: comparison.kind === 'same' ? 'unchanged' : 'ahead' }
  }

  /** Compare the local log with the remote manifest; a behind result carries the events to append. */
  private async compare(
    header: SessionHeader, manifest: SessionManifest, snapshot: SessionPersistenceSnapshot, signal?: AbortSignal,
  ): Promise<Comparison> {
    const handle = await this.options.persistence.open(header.id, 'read', signal === undefined ? undefined : { signal })
    try {
      const eventAt = async (seq: number): Promise<SessionEvent | undefined> => (await handle.read(seq, 1)).events[0]
      const count = await localCount(handle, snapshot)
      if (count >= manifest.eventCount) {
        const probe = await eventAt(manifest.eventCount - 1)
        if (probe === undefined) return { kind: 'diverged' }
        if (eventHash(probe) !== manifest.headHash) {
          const [head] = await this.download(manifest, manifest.eventCount - 1, signal)
          if (head === undefined || !equivalentEvents(probe, head)) return { kind: 'diverged' }
        }
        return { kind: count === manifest.eventCount ? 'same' : 'ahead' }
      }
      if (count === 0) return { kind: 'behind', missing: await this.download(manifest, 0, signal) }
      // Behind the remote: the local log must be a prefix of it, so the event before the gap has to match.
      const [overlap, ...missing] = await this.download(manifest, count - 1, signal)
      const localTail = await eventAt(count - 1)
      if (localTail === undefined || overlap === undefined || !equivalentEvents(localTail, overlap)) return { kind: 'diverged' }
      return { kind: 'behind', missing }
    } finally {
      await handle.close()
    }
  }

  private async fork(
    id: string, header: SessionHeader, manifest: SessionManifest,
    local: ReadonlyMap<string, SessionPersistenceSnapshot>, signal?: AbortSignal,
  ): Promise<PullOutcome> {
    const target = forkId(id, manifest)
    if (local.has(target)) return { id, status: 'forked', forkId: target, events: 0 }
    const events = await this.download(manifest, 0, signal)
    await this.options.importer.create({ ...header, id: brandString<SessionId>(target) }, events)
    return { id, status: 'forked', forkId: target, events: events.length }
  }

  /** Download every event from seq `from` to the end, reading only the segments that hold them. */
  private async download(manifest: SessionManifest, from: number, signal?: AbortSignal): Promise<SessionEvent[]> {
    const events: SessionEvent[] = []
    let expected = 0
    for (const segment of manifest.segments) {
      if (segment.first !== expected) throw new Error('the manifest segments are not contiguous')
      expected = segment.last + 1
      if (segment.last < from) continue
      const decoded = await decodeSegment(await this.read(segment, signal), segment)
      events.push(...decoded.filter(event => event.seq >= from))
    }
    if (expected !== manifest.eventCount) throw new Error('the manifest segments do not cover its event count')
    return events
  }

  private async read(segment: ManifestSegment, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = await this.options.remote.read(segment.path, signal)
    if (bytes === undefined) throw new Error(`segment ${segment.path} is missing on the remote`)
    return bytes
  }
}

/** The event count of a local session: the snapshot's cheap count, or a count by reading. */
function localCount(handle: LogReader, snapshot: SessionPersistenceSnapshot): number | Promise<number> {
  return snapshot.eventCount ?? countEvents(handle)
}

/** The part of a session handle the comparison reads. */
interface LogReader {
  read(offset: number, length: number): Promise<{ readonly events: readonly SessionEvent[] }>
}

/** Count the events of a log by reading it page by page. */
async function countEvents(handle: LogReader): Promise<number> {
  let count = 0
  for (;;) {
    const { events } = await handle.read(count, COUNT_PAGE)
    if (events.length === 0) return count
    count += events.length
  }
}

/**
 * Decode a directory name, keeping the name when it is not valid URI encoding.
 * @param name - the directory name.
 * @returns the session id.
 */
export function safeDecode(name: string): string {
  try {
    return decodeURIComponent(name)
  } catch (error) {
    void error // A name that is not URI-encoded cannot be one this engine wrote; it fails at the manifest read.
    return name
  }
}
