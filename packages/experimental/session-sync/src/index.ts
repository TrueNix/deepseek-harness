/**
 * Provides `ctx.sessionSync`: uploads every durable session to the remote store as immutable event segments, on a timer
 * and on demand. The remote store comes from a provider of `ctx.sessionSyncRemote`.
 *
 * @module @deepseek-ai/dsh-session-sync
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import z from '@deepseek-ai/schemastery'
import { loadDeviceId, PLUGIN_NAME } from './device.ts'
import { SessionPusher } from './push.ts'
import type { PushReport } from './push.ts'

export type { PushLimits, PushReport, SessionOutcome } from './push.ts'
export { SyncRemoteConflictError } from './remote.ts'
export type { RemoteFile, SyncRemote } from './remote.ts'
export {
  decodeManifest, encodeManifest, manifestPath, segmentPath, SESSIONS_ROOT, sessionDirectory, SYNC_LAYOUT_VERSION,
} from './layout.ts'
export type { ManifestSegment, SessionManifest } from './layout.ts'
export { canonicalJson, eventHash } from './canonical.ts'

/** What the last passes did. */
export interface SessionSyncStatus {
  /** This device's id, which manifests name as writer. */
  readonly deviceId: string
  /** Whether a pass is running now. */
  readonly running: boolean
  /** The newest finished pass, when one succeeded. */
  readonly lastSuccess?: { readonly at: number; readonly report: PushReport }
  /** The newest failed pass; cleared by the next success. */
  readonly lastError?: { readonly at: number; readonly code: string; readonly message: string }
}

/** The `sessionSync` service. */
export interface SessionSync {
  /**
   * Run a push pass now. A call while a pass is running joins that pass.
   * @param signal - cancels a pass this call starts.
   * @returns the report of the pass.
   * @throws the failure of the pass, for example `SYNC_REMOTE_CONFLICT` or a provider error.
   */
  syncNow(signal?: AbortSignal): Promise<PushReport>
  /**
   * Plan a push pass without storing anything: how many events, bytes, and commits an upload would send. Does not join
   * or block a running pass, and a later pass uploads exactly what a preview reported, plus anything added since.
   * @param signal - cancels the preview.
   * @returns the report, with `dryRun` set.
   */
  preview(signal?: AbortSignal): Promise<PushReport>
  /** @returns the state after the passes so far. */
  status(): SessionSyncStatus
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session upload service. */
    sessionSync: SessionSync
  }
}

/** Scope of the device-id credential record: this plugin's registered name. */
export const name = PLUGIN_NAME
/** Sessions to read, a remote to write, and the credential store for the device id. */
export const inject = ['sessionPersistence', 'sessionSyncRemote', 'credentials']

/** Timer and size limits. */
export interface Config {
  /** Whether a timer runs a pass every `intervalMs`; with `false`, only `syncNow()` runs one. */
  autoSync?: boolean
  /** Milliseconds between timed passes. */
  intervalMs?: number
  /** Most events in one segment. */
  maxSegmentEvents?: number
  /** Most bytes of segments and manifests in one commit. */
  maxCommitBytes?: number
  /** Times a pass starts over after the remote changed under it. */
  conflictRetries?: number
}

export const Config: z<Config> = z.object({
  autoSync: z.boolean().default(false),
  intervalMs: z.number().default(60_000),
  maxSegmentEvents: z.number().default(2_000),
  maxCommitBytes: z.number().default(20 * 1024 * 1024),
  conflictRetries: z.number().default(3),
})

/**
 * Start the service.
 * @param ctx - context carrying the injected services.
 * @param config - validated configuration.
 * @throws Error when a limit is not a positive integer.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const { autoSync, intervalMs, maxSegmentEvents, maxCommitBytes, conflictRetries } = config as Required<Config>
  for (const [field, value] of Object.entries({ intervalMs, maxSegmentEvents, maxCommitBytes })) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${PLUGIN_NAME}: ${field} must be a positive safe integer`)
  }
  if (!Number.isSafeInteger(conflictRetries) || conflictRetries < 0) {
    throw new Error(`${PLUGIN_NAME}: conflictRetries must be a non-negative safe integer`)
  }
  const deviceId = await loadDeviceId(ctx.credentials)
  const pusher = new SessionPusher({
    persistence: ctx.sessionPersistence,
    remote: ctx.sessionSyncRemote,
    deviceId,
    limits: { maxSegmentEvents, maxCommitBytes, conflictRetries },
    now: () => Date.now(),
  })
  const lifetime = new AbortController()
  let running: Promise<PushReport> | undefined
  let lastSuccess: SessionSyncStatus['lastSuccess']
  let lastError: SessionSyncStatus['lastError']

  const run = (signal?: AbortSignal): Promise<PushReport> => {
    running ??= pusher.pushOnce(signal ?? lifetime.signal).then(
      (report) => {
        lastSuccess = { at: Date.now(), report }
        lastError = undefined
        return report
      },
      (error: unknown) => {
        lastError = {
          at: Date.now(),
          code: error instanceof HarnessError ? error.code : 'SYNC_FAILED',
          message: error instanceof Error ? error.message : String(error),
        }
        throw error
      },
    ).finally(() => { running = undefined })
    return running
  }

  ctx.provide('sessionSync', {
    syncNow: signal => run(signal),
    preview: signal => pusher.pushOnce(signal ?? lifetime.signal, true),
    status: () => ({
      deviceId, running: running !== undefined,
      ...(lastSuccess === undefined ? {} : { lastSuccess }),
      ...(lastError === undefined ? {} : { lastError }),
    }),
  })
  ctx.effect(() => () => { lifetime.abort() })
  if (autoSync) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        // The failure is kept in `status()`; a timed pass has no caller to throw to.
        run().catch(() => undefined)
      }, intervalMs)
      timer.unref()
      return () => { clearInterval(timer) }
    })
  }
}
