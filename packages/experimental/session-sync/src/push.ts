/**
 * The push pass: finds sessions whose log has events the remote lacks and uploads them as immutable segments.
 *
 * State lives on the remote, not on the device. Each session's manifest records how many events the remote holds and a
 * hash of the last one, so a pass resumes after any interruption, and a device that is behind or has diverged is
 * detected by comparing that hash with the local event at the same seq. The only memory a pusher keeps is the last
 * local revision it handled per session, which a restart rebuilds by reading the remote again.
 *
 * @module @deepseek-ai/dsh-session-sync/push
 */

import type { SessionPersistence, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { equivalentEvents, eventHash, isResumeMarker } from './canonical.ts'
import {
  decodeManifest, decodeSegment, encodeManifest, encodeSegment, manifestPath, segmentPath, SESSIONS_ROOT, SYNC_LAYOUT_VERSION,
  sessionDirectory,
} from './layout.ts'
import type { ManifestSegment, SessionManifest } from './layout.ts'
import { SyncRemoteConflictError } from './remote.ts'
import type { RemoteFile, SyncRemote } from './remote.ts'

/** Limits of one push pass. */
export interface PushLimits {
  /** Most events in one segment. */
  readonly maxSegmentEvents: number
  /** Most bytes of compressed segments and manifests in one commit; a single larger segment still commits alone. */
  readonly maxCommitBytes: number
  /** Times a pass starts over after the remote changed under a commit. */
  readonly conflictRetries: number
}

/** What happened to one session in a pass. */
export type SessionOutcome =
  | { readonly id: string; readonly status: 'pushed'; readonly events: number }
  | { readonly id: string; readonly status: 'unchanged' }
  | { readonly id: string; readonly status: 'behind' }
  | { readonly id: string; readonly status: 'diverged' }
  | { readonly id: string; readonly status: 'failed'; readonly message: string }

/** The result of one pass. */
export interface PushReport {
  /** Outcome per session the pass examined; sessions whose local revision did not change are not listed. */
  readonly sessions: readonly SessionOutcome[]
  /** Events uploaded, or that an upload would send in a dry run. */
  readonly events: number
  /** Commits made, or that an upload would make in a dry run. */
  readonly commits: number
  /** Bytes of compressed segments and manifests sent, or that an upload would send in a dry run. */
  readonly bytes: number
  /** Whether the pass only planned: nothing was stored and no revision was remembered. */
  readonly dryRun: boolean
}

/** The dependencies of a pusher. */
export interface PusherOptions {
  /** Local durable sessions. */
  readonly persistence: SessionPersistence
  /** Where the segments go. */
  readonly remote: SyncRemote
  /** This device's id, written into manifests. */
  readonly deviceId: string
  /** Pass limits. */
  readonly limits: PushLimits
  /** Clock for manifest timestamps. */
  readonly now: () => number
}

/** An open local session. */
type SessionHandle = Awaited<ReturnType<SessionPersistence['open']>>

/** One segment with the manifest that includes it. */
interface Unit {
  readonly id: string
  readonly segment: RemoteFile
  readonly manifest: SessionManifest
  readonly bytes: number
}

/** The work one session needs. */
interface SessionPlan {
  readonly outcome: SessionOutcome
  readonly units: readonly Unit[]
}

/** Uploads new session events to a remote store. */
export class SessionPusher {
  private readonly revisions = new Map<string, string>()

  constructor(private readonly options: PusherOptions) {}

  /**
   * Run one pass: flush local sessions and upload what the remote lacks.
   * @param signal - cancellation.
   * @param dryRun - plan the upload and report its size without storing anything.
   * @returns the report.
   * @throws SyncRemoteConflictError when the remote kept changing for every retry.
   */
  async pushOnce(signal?: AbortSignal, dryRun = false): Promise<PushReport> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.pass(signal, dryRun)
      } catch (error) {
        if (!(error instanceof SyncRemoteConflictError) || attempt >= this.options.limits.conflictRetries) throw error
      }
    }
  }

  private async pass(signal: AbortSignal | undefined, dryRun: boolean): Promise<PushReport> {
    const { persistence, deviceId } = this.options
    // Reads see events that are only buffered; flushing first means nothing is uploaded that a crash could lose locally.
    await persistence.flush()
    const snapshots = await persistence.list(signal === undefined ? undefined : { signal })
    const directories = this.lazyDirectories(signal)
    const outcomes: SessionOutcome[] = []
    const units: Unit[] = []
    const revisionOf = new Map<string, string>()
    for (const snapshot of snapshots) {
      const id = snapshot.header.id
      if (this.revisions.get(id) === snapshot.revision) continue
      let plan: SessionPlan
      try {
        plan = await this.plan(snapshot, directories, signal)
      } catch (error) {
        if (signal?.aborted === true) throw error
        outcomes.push({ id, status: 'failed', message: error instanceof Error ? error.message : String(error) })
        continue
      }
      outcomes.push(plan.outcome)
      units.push(...plan.units)
      revisionOf.set(id, snapshot.revision)
    }
    const batches = this.group(units)
    if (!dryRun) {
      for (const batch of batches) {
        await this.options.remote.commit(this.filesOf(batch), `Sync ${new Set(batch.map(unit => unit.id)).size} session(s) from ${deviceId}`, signal)
      }
      // After a failed pass nothing is cached, so the next pass reads each manifest again and finds what was committed.
      for (const [id, revision] of revisionOf) this.revisions.set(id, revision)
    }
    const events = outcomes.reduce((sum, outcome) => (outcome.status === 'pushed' ? sum + outcome.events : sum), 0)
    return { sessions: outcomes, events, commits: batches.length, bytes: units.reduce((sum, unit) => sum + unit.bytes, 0), dryRun }
  }

  /** The set of session directories on the remote, listed at most once per pass and only when a session needs it. */
  private lazyDirectories(signal?: AbortSignal): () => Promise<ReadonlySet<string>> {
    let listing: Promise<ReadonlySet<string>> | undefined
    return () => {
      listing ??= this.options.remote.listChildren(SESSIONS_ROOT, signal).then(names => new Set(names))
      return listing
    }
  }

  /** Whether the remote head event differs from the local one only as two resume markers do. */
  private async remoteHeadMatches(manifest: SessionManifest, local: SessionEvent, signal?: AbortSignal): Promise<boolean> {
    const segment = manifest.segments.at(-1)
    const bytes = segment === undefined ? undefined : await this.options.remote.read(segment.path, signal)
    const events = segment === undefined || bytes === undefined ? [] : await decodeSegment(bytes, segment)
    const head = events.at(-1)
    return head !== undefined && equivalentEvents(local, head)
  }

  /**
   * Prepare to replace a remote tail that consists only of resume markers: the remote then holds nothing this device
   * lacks, so the local events take its place. Needs the local log to match the remote one just before that tail.
   * @returns the manifest cut back to before the tail and the segment that cut shortens, or undefined when the remote
   *   tail holds other events or the histories differ before it.
   */
  private async rewind(
    id: string, manifest: SessionManifest, handle: SessionHandle, signal?: AbortSignal,
  ): Promise<{ readonly manifest: SessionManifest; readonly units: readonly Unit[] } | undefined> {
    const kept: ManifestSegment[] = []
    let anchor: SessionEvent | undefined
    let cut: { segment: ManifestSegment; events: SessionEvent[] } | undefined
    for (let index = manifest.segments.length - 1; index >= 0 && anchor === undefined; index -= 1) {
      const segment = manifest.segments[index] as ManifestSegment
      const bytes = await this.options.remote.read(segment.path, signal)
      if (bytes === undefined) return undefined
      const events = await decodeSegment(bytes, segment)
      const lastContent = events.findLastIndex(event => !isResumeMarker(event))
      if (lastContent === -1) continue
      anchor = events[lastContent]
      if (lastContent < events.length - 1) cut = { segment, events: events.slice(0, lastContent + 1) }
      kept.push(...manifest.segments.slice(0, cut === undefined ? index + 1 : index))
    }
    if (anchor === undefined || anchor.seq + 1 >= manifest.eventCount) return undefined
    const local = (await handle.read(anchor.seq, 1, signal === undefined ? undefined : { signal })).events
    if (!local.some(event => eventHash(event) === eventHash(anchor))) return undefined
    const base = {
      ...manifest, eventCount: anchor.seq + 1, headHash: eventHash(anchor), writer: this.options.deviceId, segments: kept,
    }
    if (cut === undefined) return { manifest: base, units: [] }
    const encoded = await encodeSegment(cut.events)
    const path = segmentPath(id, cut.segment.first, anchor.seq)
    const shortened: ManifestSegment = {
      first: cut.segment.first, last: anchor.seq, path, bytes: encoded.content.length, sha256: encoded.sha256,
    }
    const rewound: SessionManifest = { ...base, segments: [...kept, shortened] }
    return {
      manifest: rewound,
      units: [{
        id, segment: { path, content: encoded.content }, manifest: rewound, bytes: encoded.content.length + encodeManifest(rewound).length,
      }],
    }
  }

  private async plan(
    snapshot: SessionPersistenceSnapshot, directories: () => Promise<ReadonlySet<string>>, signal?: AbortSignal,
  ): Promise<SessionPlan> {
    const { persistence, remote, deviceId, limits, now } = this.options
    const id = snapshot.header.id
    const readOptions = signal === undefined ? undefined : { signal }
    let manifest: SessionManifest | undefined
    if ((await directories()).has(sessionDirectory(id))) {
      const bytes = await remote.read(manifestPath(id), signal)
      if (bytes === undefined) throw new Error(`the remote directory of session ${id} has no manifest`)
      manifest = decodeManifest(bytes)
      if (manifest === undefined) throw new Error(`the remote manifest of session ${id} is not readable by this version`)
    }
    const handle = await persistence.open(id, 'read', readOptions)
    try {
      let synced = manifest?.eventCount ?? 0
      const units: Unit[] = []
      if (manifest !== undefined && synced > 0) {
        const tail = (await handle.read(synced - 1, 1, readOptions)).events[0]
        if (tail === undefined) return { outcome: { id, status: 'behind' }, units: [] }
        if (eventHash(tail) !== manifest.headHash && !(await this.remoteHeadMatches(manifest, tail, signal))) {
          const rewound = await this.rewind(id, manifest, handle, signal)
          if (rewound === undefined) return { outcome: { id, status: 'diverged' }, units: [] }
          manifest = rewound.manifest
          synced = manifest.eventCount
          units.push(...rewound.units)
        }
      }
      if (manifest !== undefined && units.length === 0) {
        // Resume markers alone say nothing another device lacks, and uploading them would only collide with its own.
        const pending = (await handle.read(synced, limits.maxSegmentEvents, readOptions)).events
        if (pending.length < limits.maxSegmentEvents && pending.every(isResumeMarker)) {
          return { outcome: { id, status: 'unchanged' }, units }
        }
      }
      let next = synced
      for (;;) {
        const { events } = await handle.read(next, limits.maxSegmentEvents, readOptions)
        const lastEvent = events[events.length - 1]
        if (lastEvent === undefined) break
        const first = next
        const last = next + events.length - 1
        const encoded = await encodeSegment(events)
        const path = segmentPath(id, first, last)
        manifest = {
          layout: SYNC_LAYOUT_VERSION,
          sessionFormatVersion: handle.header.version,
          header: { ...handle.header },
          inheritedEventCount: handle.inheritedEventCount,
          eventCount: last + 1,
          headHash: eventHash(lastEvent),
          writer: deviceId,
          updatedAt: now(),
          lease: { device: deviceId, at: now() },
          segments: [...(manifest?.segments ?? []), { first, last, path, bytes: encoded.content.length, sha256: encoded.sha256 }],
        }
        units.push({
          id, segment: { path, content: encoded.content }, manifest, bytes: encoded.content.length + encodeManifest(manifest).length,
        })
        next = last + 1
      }
      return { outcome: { id, status: 'pushed', events: next - synced }, units }
    } finally {
      await handle.close()
    }
  }

  /** Split units into commits that stay under the byte limit, keeping each session's units in order. */
  private group(units: readonly Unit[]): Unit[][] {
    const batches: Unit[][] = []
    let bytes = 0
    for (const unit of units) {
      const current = batches[batches.length - 1]
      if (current === undefined || bytes + unit.bytes > this.options.limits.maxCommitBytes) {
        batches.push([unit])
        bytes = unit.bytes
      } else {
        current.push(unit)
        bytes += unit.bytes
      }
    }
    return batches
  }

  /** The files of one commit: every segment, and each session's newest manifest. */
  private filesOf(batch: readonly Unit[]): RemoteFile[] {
    const manifests = new Map<string, SessionManifest>()
    for (const unit of batch) manifests.set(unit.id, unit.manifest)
    return [
      ...batch.map(unit => unit.segment),
      ...[...manifests].map(([id, manifest]) => ({ path: manifestPath(id), content: encodeManifest(manifest) })),
    ]
  }
}
