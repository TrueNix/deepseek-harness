/**
 * "Continue here": the device the user continues a session on takes it over without asking. Taking over first brings the
 * session level with the remote, so the device continues from the newest history, then records itself as the holder in
 * the manifest. Other devices see the holder and receive the new events on their next pull.
 *
 * @module @deepseek-ai/dsh-session-sync/lease
 */

import { decodeManifest, encodeManifest, manifestPath, SESSIONS_ROOT } from './layout.ts'
import { safeDecode } from './pull.ts'
import type { PullOutcome, SessionPuller } from './pull.ts'
import type { SessionPusher } from './push.ts'
import { SyncRemoteConflictError } from './remote.ts'
import type { SyncRemote } from './remote.ts'

/** What {@link ContinueHere.continueHere} did. */
export type ContinueOutcome =
  | { readonly status: 'taken'; readonly previousHolder?: string }
  | { readonly status: 'held' }
  | { readonly status: 'forked'; readonly forkId: string }
  | { readonly status: 'busy' }
  | { readonly status: 'not-synced' }
  | { readonly status: 'unsupported'; readonly reason: string }
  | { readonly status: 'failed'; readonly message: string }

/** The holder of one synced session. */
export interface SessionHolder {
  /** The session id. */
  readonly id: string
  /** Id of the device that last continued the session. */
  readonly holder: string
  /** Whether this device holds it. */
  readonly heldHere: boolean
  /** Epoch milliseconds when the holder took it. */
  readonly at: number
}

/** The dependencies of {@link ContinueHere}. */
export interface ContinueOptions {
  /** Pulls the session level with the remote. */
  readonly puller: SessionPuller
  /** Uploads local events and thereby takes the lease. */
  readonly pusher: SessionPusher
  /** The store holding the manifest. */
  readonly remote: SyncRemote
  /** This device's id. */
  readonly deviceId: string
  /** Times a manifest update starts over after the remote changed. */
  readonly conflictRetries: number
  /** Clock. */
  readonly now: () => number
}

/** Takes sessions over for this device. */
export class ContinueHere {
  constructor(private readonly options: ContinueOptions) {}

  /**
   * List who holds each synced session.
   * @param signal - cancellation.
   * @returns the holders of every session whose manifest this version reads.
   */
  async holders(signal?: AbortSignal): Promise<SessionHolder[]> {
    const { remote, deviceId } = this.options
    const holders: SessionHolder[] = []
    for (const directory of await remote.listChildren(SESSIONS_ROOT, signal)) {
      const id = safeDecode(directory)
      const bytes = await remote.read(manifestPath(id), signal)
      const manifest = bytes === undefined ? undefined : decodeManifest(bytes)
      if (manifest === undefined) continue
      const holder = manifest.lease?.device ?? manifest.writer
      holders.push({ id, holder, heldHere: holder === deviceId, at: manifest.lease?.at ?? manifest.updatedAt })
    }
    return holders
  }

  /**
   * Make this device the holder of a session.
   * @param id - the session id.
   * @param signal - cancellation.
   * @returns `taken` after the device became the holder, `held` when it already was, `forked` when the local and remote
   *   histories differ (the remote one was imported under the returned id and the local one stays untouched), `busy` while
   *   another process writes the session locally, and `not-synced` when the remote has no such session.
   */
  async continueHere(id: string, signal?: AbortSignal): Promise<ContinueOutcome> {
    const { puller, pusher, remote, deviceId, conflictRetries, now } = this.options
    const pulled: PullOutcome = await puller.pullOne(id, signal)
    if (pulled.status === 'forked') return { status: 'forked', forkId: pulled.forkId }
    if (pulled.status === 'busy') return { status: 'busy' }
    if (pulled.status === 'unsupported') return { status: 'unsupported', reason: pulled.reason }
    if (pulled.status === 'failed') return { status: 'failed', message: pulled.message }
    for (let attempt = 0; ; attempt += 1) {
      const bytes = await remote.read(manifestPath(id), signal)
      const manifest = bytes === undefined ? undefined : decodeManifest(bytes)
      if (manifest === undefined) return { status: 'not-synced' }
      const holder = manifest.lease?.device ?? manifest.writer
      if (pulled.status === 'ahead') {
        // Local events exist that the remote lacks: pushing them makes this device the holder.
        await pusher.pushOnce(signal)
        return { status: 'taken', previousHolder: holder }
      }
      if (holder === deviceId) return { status: 'held' }
      try {
        const updated = { ...manifest, lease: { device: deviceId, at: now() } }
        await remote.commit([{ path: manifestPath(id), content: encodeManifest(updated) }], `Continue ${id} on ${deviceId}`, signal)
        return { status: 'taken', previousHolder: holder }
      } catch (error) {
        if (!(error instanceof SyncRemoteConflictError) || attempt >= conflictRetries) throw error
      }
    }
  }
}
