/**
 * Provides `ctx.sessionSync`: uploads every durable session to the remote store as immutable event segments, on a timer
 * and on demand. The remote store comes from a provider of `ctx.sessionSyncRemote`.
 *
 * @module @deepseek-ai/dsh-session-sync
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-data'
import { HarnessError } from '@deepseek-ai/dsh-error'
import z from '@deepseek-ai/schemastery'
import { loadDeviceId, PLUGIN_NAME } from './device.ts'
import { CredentialsSync } from './credentials-sync.ts'
import type { CredentialsReport, CredentialsStatus } from './credentials-sync.ts'
import { createSessionImporter } from './importer.ts'
import { ContinueHere } from './lease.ts'
import type { ContinueOutcome, SessionHolder } from './lease.ts'
import { SessionPuller } from './pull.ts'
import type { PullReport } from './pull.ts'
import { SessionPusher } from './push.ts'
import type { PushReport } from './push.ts'

export type { PushLimits, PushReport, SessionOutcome } from './push.ts'
export type { PullOutcome, PullReport, SessionImporter } from './pull.ts'
export { forkId } from './pull.ts'
export type { ContinueOutcome, SessionHolder } from './lease.ts'
export { CredentialsSyncError } from './credentials-sync.ts'
export type { CredentialsReport, CredentialsStatus, CredentialsSyncErrorCode } from './credentials-sync.ts'
export { SyncRemoteConflictError } from './remote.ts'
export type { RemoteFile, SyncRemote } from './remote.ts'
export {
  decodeManifest, decodeSegment, encodeManifest, manifestPath, segmentPath, SESSIONS_ROOT, sessionDirectory, SYNC_LAYOUT_VERSION,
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
  /** The newest finished pull, when one succeeded. */
  readonly lastPull?: { readonly at: number; readonly report: PullReport }
  /** The newest failed pass; cleared by the next success. */
  readonly lastError?: { readonly at: number; readonly code: string; readonly message: string }
}

/** The result of {@link SessionSync.sync}. */
export interface SyncReport {
  /** What the pull did. */
  readonly pull: PullReport
  /** What the push did. */
  readonly push: PushReport
  /** What the API key sync did; absent while this device has no passphrase or the key sync failed (see `status().lastError`). */
  readonly credentials?: CredentialsReport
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
   * Download sessions from the remote: import the missing ones, append to those that are behind, and import a diverged
   * remote history as a separate session. A call while a pull is running joins it.
   * @param signal - cancels a pull this call starts.
   * @returns the report of the pull.
   * @throws the failure of the pull, for example a provider error.
   */
  pullNow(signal?: AbortSignal): Promise<PullReport>
  /**
   * Pull, then push, so a device first takes what other devices wrote and only then uploads its own events.
   * @param signal - cancels the pass.
   * @returns both reports.
   * @throws the failure of either pass; a failed pull skips the push.
   */
  sync(signal?: AbortSignal): Promise<SyncReport>
  /**
   * Continue a session on this device: take it over automatically, without asking, after bringing it level with the
   * remote. If the local and remote histories differ, the remote one is imported as a separate session and the local one
   * stays untouched.
   * @param id - the session id.
   * @param signal - cancels the takeover.
   * @returns how the takeover ended.
   * @throws the failure of the remote, for example a provider error.
   */
  continueHere(id: string, signal?: AbortSignal): Promise<ContinueOutcome>
  /**
   * List the device that holds each synced session.
   * @param signal - cancels the listing.
   * @returns one entry per readable remote session.
   */
  holders(signal?: AbortSignal): Promise<SessionHolder[]>
  /** Encrypted API keys, shared through a passphrase the user chooses once per device. */
  readonly credentials: {
    /** @returns whether this device holds the passphrase. */
    status(): Promise<CredentialsStatus>
    /**
     * Store the passphrase on this device after checking it opens the existing bundle. The first device chooses it.
     * @param passphrase - at least 8 characters.
     * @param signal - cancels the check.
     * @throws CredentialsSyncError `SYNC_PASSPHRASE_REQUIRED` or `SYNC_PASSPHRASE_INVALID`.
     */
    setPassphrase(passphrase: string, signal?: AbortSignal): Promise<void>
    /** Remove the passphrase from this device. */
    clearPassphrase(): Promise<void>
    /**
     * Download missing API keys and upload this device's keys; existing local keys are never overwritten.
     * @param signal - cancels the sync.
     * @returns how many keys were stored here and uploaded.
     */
    sync(signal?: AbortSignal): Promise<CredentialsReport>
  }
  /**
   * Plan a push pass without storing anything: how many events, bytes, and commits an upload would send. Does not join
   * or block a running pass, and a later pass uploads exactly what a preview reported, plus anything added since.
   * @param signal - cancels the preview.
   * @returns the report, with `dryRun` set.
   */
  preview(signal?: AbortSignal): Promise<PushReport>
  /**
   * Report what the passes so far did.
   * @returns the device id, whether a pass runs, and the newest success, pull, and error.
   */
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
  const puller = new SessionPuller({
    persistence: ctx.sessionPersistence,
    remote: ctx.sessionSyncRemote,
    importer: createSessionImporter({
      persistence: ctx.sessionPersistence,
      services: () => {
        const sessionData = ctx.get('sessionData')
        const agents = ctx.get('agents')
        return sessionData === undefined || agents === undefined ? undefined : { sessionData, agents }
      },
      signal: lifetime.signal,
    }),
  })
  const lease = new ContinueHere({
    puller, pusher, remote: ctx.sessionSyncRemote, deviceId, conflictRetries, now: () => Date.now(),
  })
  let pushing: Promise<PushReport> | undefined
  let pulling: Promise<PullReport> | undefined
  let lastSuccess: SessionSyncStatus['lastSuccess']
  let lastPull: SessionSyncStatus['lastPull']
  let lastError: SessionSyncStatus['lastError']

  const record = (error: unknown): void => {
    lastError = {
      at: Date.now(),
      code: error instanceof HarnessError ? error.code : 'SYNC_FAILED',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  const fail = (error: unknown): never => {
    record(error)
    throw error
  }

  const credentialsSync = new CredentialsSync({
    credentials: ctx.credentials, remote: ctx.sessionSyncRemote, deviceId, now: () => Date.now(),
  })

  const run = (signal?: AbortSignal): Promise<PushReport> => {
    pushing ??= pusher.pushOnce(signal ?? lifetime.signal).then(
      (report) => {
        lastSuccess = { at: Date.now(), report }
        lastError = undefined
        return report
      },
      fail,
    ).finally(() => { pushing = undefined })
    return pushing
  }

  const pull = (signal?: AbortSignal): Promise<PullReport> => {
    pulling ??= puller.pullOnce(signal ?? lifetime.signal).then(
      (report) => {
        lastPull = { at: Date.now(), report }
        lastError = undefined
        return report
      },
      fail,
    ).finally(() => { pulling = undefined })
    return pulling
  }

  const sync = async (signal?: AbortSignal): Promise<SyncReport> => {
    const pulled = await pull(signal)
    const pushed = await run(signal)
    if (!(await credentialsSync.status()).passphraseSet) return { pull: pulled, push: pushed }
    try {
      return { pull: pulled, push: pushed, credentials: await credentialsSync.sync(signal ?? lifetime.signal) }
    } catch (error) {
      // Sessions are already synced; a key sync failure, such as a wrong passphrase, is shown in the status.
      record(error)
      return { pull: pulled, push: pushed }
    }
  }

  ctx.provide('sessionSync', {
    syncNow: signal => run(signal),
    pullNow: signal => pull(signal),
    sync,
    continueHere: (id, signal) => lease.continueHere(id, signal ?? lifetime.signal),
    holders: signal => lease.holders(signal ?? lifetime.signal),
    credentials: {
      status: () => credentialsSync.status(),
      setPassphrase: (passphrase, signal) => credentialsSync.setPassphrase(passphrase, signal ?? lifetime.signal),
      clearPassphrase: () => credentialsSync.clearPassphrase(),
      sync: signal => credentialsSync.sync(signal ?? lifetime.signal),
    },
    preview: signal => pusher.pushOnce(signal ?? lifetime.signal, true),
    status: () => ({
      deviceId, running: pushing !== undefined || pulling !== undefined,
      ...(lastSuccess === undefined ? {} : { lastSuccess }),
      ...(lastPull === undefined ? {} : { lastPull }),
      ...(lastError === undefined ? {} : { lastError }),
    }),
  })
  ctx.effect(() => () => { lifetime.abort() })
  if (autoSync) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        // The failure is kept in `status()`; a timed pass has no caller to throw to.
        sync().catch(() => undefined)
      }, intervalMs)
      timer.unref()
      return () => { clearInterval(timer) }
    })
  }
}
