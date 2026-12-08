/**
 * Authenticated Client access to GitHub session sync: sign-in with the device flow, a preview of the upload, manual
 * sync, and a persisted automatic sync whose timer runs on the Host. The Client reads one JSON view and never receives
 * a token.
 * @module @deepseek-ai/dsh-session-sync-remote
 */
import { Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-session-sync'
import type { GithubSignInStatus, LoginAttempt } from '@deepseek-ai/dsh-session-sync-github'
import type {} from '@deepseek-ai/dsh-settings'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionSyncLogin, SessionSyncPreview, SessionSyncProblem, SessionSyncView } from './types.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Experimental session sync Remote controller. */
    sessionSyncControl: SessionSyncController
  }
}

/** Timing of the Host's timed sync and of what Clients observe. */
export interface Config {
  /** Saved preference: whether a timer runs `sessionSync.sync()`. Written by `setAutoSync()` into this plugin's profile entry. */
  autoSync: Volatile<boolean>
  /** Milliseconds between timed sync passes while `autoSync` is on. */
  intervalMs: number
  /** Milliseconds between two reads of the sync status for a following Client. */
  pollMs: number
  /** Milliseconds a GitHub account check stays current before a following Client causes the next one. */
  accountRefreshMs: number
}

type Repo = NonNullable<SessionSyncView['repo']>

function problemOf(error: unknown): SessionSyncProblem {
  return {
    code: error instanceof HarnessError ? error.code : 'SYNC_FAILED',
    message: error instanceof Error ? error.message : String(error),
  }
}

function failed(error: unknown): RemoteError<'sessionSync/failed'> {
  const { code, message } = problemOf(error)
  return new RemoteError('sessionSync/failed', message, { reason: message, code }, { cause: error })
}

/** Sign-in and sync controls for the owner; no call reads from or submits to an Agent or appends a Session event. */
export default class SessionSyncController extends TypertRemoteService {
  static inject = ['sessionSync', 'sessionSyncGithub', 'typert']
  static Config = z.object({
    autoSync: z.boolean().default(false).volatile(),
    intervalMs: z.number().min(1_000).default(60_000),
    pollMs: z.number().min(100).default(2_000),
    accountRefreshMs: z.number().min(1_000).default(60_000),
  })

  /** Profile-local entry id used by Settings; absent when the plugin was mounted without Loader. */
  private readonly entryId: string | undefined
  private readonly lifetime = new AbortController()
  private readonly observers = new Set<() => void>()
  private readonly background = new Set<Promise<unknown>>()
  private timer: ReturnType<typeof setInterval> | undefined
  private ticking = false
  private login: { readonly attempt: AbortController; readonly code: SessionSyncLogin } | undefined
  /** Last GitHub answer; `undefined` before the first check. */
  private account: GithubSignInStatus | undefined
  private accountCheckedAt = Number.NEGATIVE_INFINITY
  private accountCheck: Promise<void> | undefined
  private accountProblem: SessionSyncProblem | undefined
  private repo: Repo | undefined
  /** The failure of the newest action, cleared when the next action starts. */
  private actionProblem: SessionSyncProblem | undefined
  /** Whether a preview finished since the last sign-in change. */
  private previewed = false

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'sessionSyncControl', { namespace: 'sessionSync' })
    this.entryId = ctx.fiber.entry?.options.id
    ctx.on('loader/volatile-update', () => { this.reconcile() })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Session sync controller disposed'))
      this.stopTimer()
      await Promise.allSettled([...this.background])
      this.observers.clear()
    })
    this.reconcile()
  }

  /**
   * Follow the sign-in, repository, and sync state, so the card shows a device code, the last sync, and failures
   * without polling.
   * @param signal - Client observation lifetime.
   * @returns the current view, then each change of it.
   */
  @Remote({ mode: 'stream' })
  async *follow(signal: AbortSignal): AsyncIterable<SessionSyncView> {
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    let last: string | undefined
    while (!stop.aborted) {
      await this.refreshAccount(false)
      const view = this.view((await this.ctx.sessionSync.credentials.status()).passphraseSet), key = JSON.stringify(view)
      if (key !== last) {
        last = key
        yield view
      }
      await this.waitForChange(stop)
    }
  }

  /**
   * Request a GitHub device code, publish it through `follow()`, and wait for the owner's approval in the background.
   * A later call replaces the attempt in progress.
   * @param signal - Client cancellation of the request for the code.
   * @returns the code to show.
   */
  @Remote
  async beginLogin(signal: AbortSignal): Promise<SessionSyncLogin> {
    this.abandonLogin()
    this.actionProblem = undefined
    let started: LoginAttempt
    try {
      started = await this.ctx.sessionSyncGithub.beginLogin(AbortSignal.any([signal, this.lifetime.signal]))
    } catch (error) {
      this.actionProblem = problemOf(error)
      this.publish()
      throw failed(error)
    }
    const attempt = new AbortController()
    const code: SessionSyncLogin = {
      userCode: started.userCode, verificationUri: started.verificationUri, expiresAt: started.expiresAt,
    }
    const current = { attempt, code }
    this.login = current
    const waiting: Promise<void> = started.complete(AbortSignal.any([attempt.signal, this.lifetime.signal])).then(
      async () => {
        if (this.login !== current) return
        this.login = undefined
        this.changeSignIn()
        await this.refreshAccount(true)
      },
      (error: unknown) => {
        if (this.login !== current) return
        this.login = undefined
        this.actionProblem = problemOf(error)
      },
    ).finally(() => { this.background.delete(waiting); this.publish() })
    this.background.add(waiting)
    this.publish()
    return code
  }

  /** Abandon the login in progress; no effect without one. */
  @Remote
  cancelLogin(): Promise<void> {
    this.abandonLogin()
    this.publish()
    return Promise.resolve()
  }

  /**
   * Remove the stored GitHub sign-in and, so that signing in again never resumes uploads unseen, turn automatic sync
   * off. The token stays valid on GitHub until revoked there.
   */
  @Remote
  async logout(): Promise<void> {
    this.abandonLogin()
    this.actionProblem = undefined
    try {
      if (this.config.autoSync.get()) await this.saveAutoSync(false)
      await this.ctx.sessionSyncGithub.logout()
    } catch (error) {
      this.actionProblem = problemOf(error)
      this.publish()
      throw failed(error)
    }
    this.changeSignIn()
    await this.refreshAccount(true)
    this.publish()
  }

  /**
   * Plan an upload without storing anything.
   * @param signal - Client cancellation.
   * @returns what an upload now would send; enables `setAutoSync(true)` until the sign-in changes.
   */
  @Remote
  async preview(signal: AbortSignal): Promise<SessionSyncPreview> {
    this.actionProblem = undefined
    try {
      const report = await this.ctx.sessionSync.preview(AbortSignal.any([signal, this.lifetime.signal]))
      this.previewed = true
      const { events, bytes, commits } = report
      return { events, bytes, commits, sessions: report.sessions.filter(outcome => outcome.status === 'pushed').length }
    } catch (error) {
      this.actionProblem = problemOf(error)
      throw failed(error)
    } finally {
      this.publish()
    }
  }

  /**
   * Pull what other devices wrote, then upload this device's events. The outcome is in the next view.
   * @param signal - Client cancellation.
   */
  @Remote
  async syncNow(signal: AbortSignal): Promise<void> {
    this.actionProblem = undefined
    this.publish()
    try {
      await this.ctx.sessionSync.sync(AbortSignal.any([signal, this.lifetime.signal]))
    } catch (error) {
      throw failed(error)
    } finally {
      this.publish()
    }
  }

  /**
   * Save whether the Host syncs on a timer.
   * @param enabled - `true` requires a finished `preview()` since the last sign-in change.
   * @throws RemoteError `sessionSync/preview-required` when enabling without a preview.
   */
  @Remote
  async setAutoSync(enabled: boolean): Promise<void> {
    if (enabled && !this.previewed) {
      throw new RemoteError('sessionSync/preview-required', 'Preview the upload before enabling automatic sync', {
        reason: 'preview-required',
      })
    }
    this.actionProblem = undefined
    try {
      await this.saveAutoSync(enabled)
    } catch (error) {
      this.actionProblem = problemOf(error)
      throw failed(error)
    } finally {
      this.publish()
    }
  }

  /**
   * Store the passphrase that encrypts the API keys uploaded with the sessions. The first device to set one chooses it
   * for all devices; a later device must enter the same one, which is checked against the uploaded bundle.
   * @param passphrase - at least eight characters; stored on this device only and never returned.
   * @param signal - Client cancellation.
   */
  @Remote
  async setPassphrase(passphrase: string, signal: AbortSignal): Promise<void> {
    this.actionProblem = undefined
    try {
      await this.ctx.sessionSync.credentials.setPassphrase(passphrase, AbortSignal.any([signal, this.lifetime.signal]))
    } catch (error) {
      this.actionProblem = problemOf(error)
      throw failed(error)
    } finally {
      this.publish()
    }
  }

  /** Remove the passphrase from this device, which stops API key sync here; the uploaded bundle stays. */
  @Remote
  async clearPassphrase(): Promise<void> {
    this.actionProblem = undefined
    try {
      await this.ctx.sessionSync.credentials.clearPassphrase()
    } catch (error) {
      this.actionProblem = problemOf(error)
      throw failed(error)
    } finally {
      this.publish()
    }
  }

  /** Persist the preference; the live update it causes starts or stops the timer. */
  private async saveAutoSync(enabled: boolean): Promise<void> {
    const settings = this.ctx.get('settings')
    if (settings === undefined || this.entryId === undefined) {
      throw new Error('Saving automatic sync requires the settings service and a profile entry')
    }
    await settings.update(this.entryId, { autoSync: enabled })
  }

  /** Start or stop the timer to match the saved preference. */
  private reconcile(): void {
    const wanted = this.config.autoSync.get()
    if (!wanted) {
      this.stopTimer()
    } else if (this.timer === undefined) {
      this.timer = setInterval(() => { void this.tick() }, this.config.intervalMs)
      this.timer.unref()
    }
    this.publish()
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** One timed pass; a pass that fails is reported by `sessionSync.status()`, and one still running is not doubled. */
  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      if (await this.ctx.sessionSyncGithub.token() !== undefined) await this.ctx.sessionSync.sync(this.lifetime.signal)
    } catch (_reported) {
      // The failure is in `sessionSync.status().lastError`, which the view shows; a timed pass has no caller to throw to.
    } finally {
      this.ticking = false
      this.publish()
    }
  }

  private abandonLogin(): void {
    this.login?.attempt.abort(new Error('Login replaced or cancelled'))
    this.login = undefined
  }

  /** Forget everything tied to the previous sign-in. */
  private changeSignIn(): void {
    this.previewed = false
    this.repo = undefined
    this.account = undefined
  }

  /**
   * Ask GitHub whether the sign-in holds, and find the repository once it does. Checks run one after another, so a
   * forced check always ends after the one it follows. Failures are kept for the view, never thrown.
   */
  private refreshAccount(force: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      if (!force && Date.now() - this.accountCheckedAt < this.config.accountRefreshMs) return
      try {
        const status = await this.ctx.sessionSyncGithub.status(this.lifetime.signal)
        this.account = status
        this.accountProblem = undefined
        if (!status.signedIn) this.repo = undefined
        else if (this.repo === undefined) {
          const { name, url } = await this.ctx.sessionSyncGithub.ensureRepo(this.lifetime.signal)
          this.repo = { name, url }
        }
      } catch (error) {
        this.accountProblem = problemOf(error)
      }
      this.accountCheckedAt = Date.now()
    }
    const next = (this.accountCheck ?? Promise.resolve()).then(run)
    this.accountCheck = next
    void next.finally(() => { if (this.accountCheck === next) this.accountCheck = undefined })
    return next
  }

  private view(passphraseSet: boolean): SessionSyncView {
    const status = this.ctx.sessionSync.status(), account = this.account
    const times = [status.lastSuccess?.at, status.lastPull?.at].filter(time => time !== undefined)
    const error = this.actionProblem ?? this.accountProblem
      ?? (status.lastError === undefined ? undefined : { code: status.lastError.code, message: status.lastError.message })
    return {
      signedIn: account?.signedIn === true,
      ...account?.signedIn === true ? { account: { login: account.account.login } } : {},
      ...this.repo === undefined ? {} : { repo: this.repo },
      deviceId: status.deviceId,
      running: status.running,
      autoSync: this.config.autoSync.get(),
      passphraseSet,
      ...times.length === 0 ? {} : { lastSyncAt: Math.max(...times) },
      ...error === undefined ? {} : { lastError: error },
      ...this.login === undefined ? {} : { login: this.login.code },
    }
  }

  private publish(): void {
    for (const wake of [...this.observers]) wake()
  }

  /** Wait until something publishes, the poll interval passes, or the observer stops. */
  private waitForChange(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.observers.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, this.config.pollMs)
      this.observers.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}
