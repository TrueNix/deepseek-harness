/** Sign-in, preview, sync, and the persisted timed sync through the session sync Remote methods. */
import { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { GithubSignInStatus, LoginAttempt } from '@deepseek-ai/dsh-session-sync-github'
import type { SessionSyncStatus } from '@deepseek-ai/dsh-session-sync'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it, vi } from 'vitest'
import SessionSyncController from '../src/index.ts'
import type { SessionSyncPreview, SessionSyncView } from '../src/types.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

const roots: Context[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map(root => root.fiber.dispose()))
})

const never = new AbortController().signal
const ACCOUNT: GithubSignInStatus = { signedIn: true, account: { login: 'octo', scope: 'repo', host: 'github.com' } }
const REPO = { owner: 'octo', name: 'deepseek-harness-sessions-2', url: 'https://github.com/octo/deepseek-harness-sessions-2' }

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

/** The sign-in service double: tests set `github.state` and read the calls. */
function fakes() {
  const github = {
    state: { signedIn: false } as GithubSignInStatus,
    statusFailure: undefined as unknown,
    repoFailure: undefined as unknown,
    status: vi.fn(async (_signal?: AbortSignal) => {
      if (github.statusFailure !== undefined) throw github.statusFailure
      return github.state
    }),
    ensureRepo: vi.fn(async (_signal?: AbortSignal) => {
      if (github.repoFailure !== undefined) throw github.repoFailure
      return REPO
    }),
    token: vi.fn(async () => github.state.signedIn ? 'secret-token' : undefined),
    logout: vi.fn(async () => { github.state = { signedIn: false } }),
    beginLogin: vi.fn(async (_signal?: AbortSignal): Promise<LoginAttempt> => { throw new Error('unset') }),
  }
  const sync = {
    current: { deviceId: 'device-1', running: false } as SessionSyncStatus,
    status: vi.fn(() => sync.current),
    credentials: {
      held: false,
      status: vi.fn(async () => ({ passphraseSet: sync.credentials.held })),
      setPassphrase: vi.fn(async (_passphrase: string, _signal?: AbortSignal) => { sync.credentials.held = true }),
      clearPassphrase: vi.fn(async () => { sync.credentials.held = false }),
    },
    preview: vi.fn(async (_signal?: AbortSignal) => ({
      sessions: [
        { id: 'a', status: 'pushed' as const, events: 3 }, { id: 'b', status: 'unchanged' as const },
        { id: 'c', status: 'pushed' as const, events: 1 },
      ],
      events: 4, commits: 1, bytes: 900, dryRun: true,
    })),
    sync: vi.fn(async (_signal?: AbortSignal) => ({
      pull: { sessions: [], events: 0 }, push: { sessions: [], events: 0, commits: 0, bytes: 0, dryRun: false },
    })),
  }
  return { github, sync }
}

/** A login attempt whose approval the test decides. */
function attempt(code = 'ABCD-1234', ignoreAbort = false) {
  const expiresAt = 1_800_000_000_000
  const approval = deferred<unknown>()
  const complete = vi.fn((signal?: AbortSignal) => {
    if (ignoreAbort || signal === undefined) return approval.promise
    // GitHub's wait ends with the signal.
    return Promise.race([approval.promise, new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    })])
  })
  const started = { userCode: code, verificationUri: 'https://github.com/login/device', expiresAt, complete } as unknown as LoginAttempt
  return { started, approval, complete }
}

const POLL = { pollMs: 100, accountRefreshMs: 1_000, intervalMs: 1_000 }

function fixture(config: { autoSync?: boolean } = {}) {
  const ctx = new Context(); roots.push(ctx)
  const doubles = fakes()
  ctx.provide('sessionSync', doubles.sync as never)
  ctx.provide('sessionSyncGithub', doubles.github as never)
  const api = new SessionSyncController(ctx, SessionSyncController.Config({ ...POLL, ...config }))
  return { ctx, api, ...doubles }
}

/** Follow until the test stops; `views` receives each distinct view. */
function follow(api: SessionSyncController) {
  const stop = new AbortController(), views: SessionSyncView[] = []
  const done = (async () => { for await (const view of api.follow(stop.signal)) views.push(view) })()
  return { views, stop: async () => { stop.abort(); await done } }
}

it('binds the controller to the sessionSync namespace and declares every Remote method', () => {
  const { api } = fixture()
  expect(api.typertRemote.namespace).toBe('sessionSync')
  expect(api.typertRemote.serviceKey).toBe('sessionSyncControl')
  expect(remoteMethods(api).map(marker => marker.method).sort())
    .toEqual(['beginLogin', 'cancelLogin', 'clearPassphrase', 'follow', 'logout', 'preview', 'setAutoSync', 'setPassphrase', 'syncNow'])
})

it('follows a signed-out view, reports each change once, and never carries a token', async () => {
  const b = fixture()
  const f = follow(b.api), second = follow(b.api)
  await expect.poll(() => f.views.length).toBe(1)
  expect(f.views[0]).toEqual({ signedIn: false, deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false })
  b.github.state = ACCOUNT
  b.sync.current = {
    deviceId: 'device-1', running: true,
    lastSuccess: { at: 1_000, report: { sessions: [], events: 0, commits: 0, bytes: 0, dryRun: false } },
    lastPull: { at: 2_000, report: { sessions: [], events: 0 } },
    lastError: { at: 3_000, code: 'SYNC_REMOTE_CONFLICT', message: 'moved' },
  }
  // The sync status shows at once; the account is read again only after `accountRefreshMs`.
  await expect.poll(() => f.views.length).toBe(2)
  expect(f.views[1]).toMatchObject({ signedIn: false, running: true, lastSyncAt: 2_000 })
  await expect.poll(() => f.views.length, { timeout: 3_000 }).toBe(3)
  expect(f.views[2]).toEqual({
    signedIn: true, account: { login: 'octo' }, repo: { name: REPO.name, url: REPO.url }, deviceId: 'device-1', running: true,
    autoSync: false, passphraseSet: false, lastSyncAt: 2_000, lastError: { code: 'SYNC_REMOTE_CONFLICT', message: 'moved' },
  })
  expect(JSON.stringify(f.views)).not.toContain('secret-token')
  // A later check finds the repository known and does not look it up again.
  const checks = b.github.status.mock.calls.length
  await expect.poll(() => b.github.status.mock.calls.length, { timeout: 3_000 }).toBeGreaterThan(checks)
  expect(f.views).toHaveLength(3)
  expect(b.github.ensureRepo).toHaveBeenCalledOnce()
  await second.stop()
  await f.stop()
})

it('reports an unreachable GitHub and a failed repository lookup without losing the view', async () => {
  const b = fixture()
  b.github.statusFailure = new HarnessError('offline', 'GITHUB_AUTH_REQUEST_FAILED')
  const f = follow(b.api)
  await expect.poll(() => f.views.length).toBe(1)
  expect(f.views[0]).toMatchObject({ signedIn: false, lastError: { code: 'GITHUB_AUTH_REQUEST_FAILED', message: 'offline' } })
  b.github.statusFailure = undefined
  b.github.state = ACCOUNT
  b.github.repoFailure = 'rate limited'
  await expect.poll(() => f.views.at(-1)?.account?.login, { timeout: 3_000 }).toBe('octo')
  expect(f.views.at(-1)).toMatchObject({ signedIn: true, lastError: { code: 'SYNC_FAILED', message: 'rate limited' } })
  expect(f.views.at(-1)?.repo).toBeUndefined()
  b.github.repoFailure = undefined
  await expect.poll(() => f.views.at(-1)?.repo?.name, { timeout: 3_000 }).toBe(REPO.name)
  expect(f.views.at(-1)?.lastError).toBeUndefined()
  b.github.state = { signedIn: false }
  await expect.poll(() => f.views.at(-1)?.signedIn, { timeout: 3_000 }).toBe(false)
  expect(f.views.at(-1)?.repo).toBeUndefined()
  await f.stop()
})

it('ends a follow that was already aborted, or aborted while the last view was being read', async () => {
  const b = fixture()
  const aborted = new AbortController()
  aborted.abort()
  for await (const _view of b.api.follow(aborted.signal)) throw new Error('an aborted follow yields nothing')
  const stop = new AbortController()
  const seen: SessionSyncView[] = []
  for await (const view of b.api.follow(stop.signal)) {
    seen.push(view)
    stop.abort()
  }
  expect(seen).toHaveLength(1)
})

it('shows the device code at once, signs in in the background, and finds the repository', async () => {
  const b = fixture()
  const login = attempt()
  b.github.beginLogin.mockResolvedValue(login.started)
  const f = follow(b.api)
  await expect.poll(() => f.views.length).toBe(1)
  const code = await b.api.beginLogin(never)
  expect(code).toEqual({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: 1_800_000_000_000 })
  await expect.poll(() => f.views.at(-1)?.login).toEqual(code)
  b.github.state = ACCOUNT
  login.approval.resolve({ login: 'octo' })
  await expect.poll(() => f.views.at(-1)?.account?.login).toBe('octo')
  expect(f.views.at(-1)?.login).toBeUndefined()
  expect(f.views.at(-1)?.repo?.name).toBe(REPO.name)
  await f.stop()
})

it('replaces an attempt in progress and ignores what the replaced attempt reports', async () => {
  const b = fixture()
  const first = attempt('FIRST-0001', true), second = attempt('SECOND-002')
  b.github.beginLogin.mockResolvedValueOnce(first.started).mockResolvedValueOnce(second.started)
  await b.api.beginLogin(never)
  const firstSignal = first.complete.mock.calls[0]?.[0]
  await b.api.beginLogin(never)
  expect(firstSignal?.aborted).toBe(true)
  first.approval.resolve({ login: 'late' })
  await Promise.resolve()
  const f = follow(b.api)
  await expect.poll(() => f.views.length).toBe(1)
  expect(f.views[0]).toMatchObject({ signedIn: false, login: { userCode: 'SECOND-002' } })
  await f.stop()
  const failing = attempt('THIRD-0003')
  b.github.beginLogin.mockResolvedValueOnce(failing.started)
  await b.api.beginLogin(never)
  second.approval.reject(new Error('replaced attempt failed'))
  await Promise.resolve()
  const view = follow(b.api)
  await expect.poll(() => view.views.length).toBe(1)
  expect(view.views[0]?.lastError).toBeUndefined()
  expect(view.views[0]?.login?.userCode).toBe('THIRD-0003')
  await view.stop()
})

it('reports a login that GitHub ends, and a failed request for the code', async () => {
  const b = fixture()
  const login = attempt()
  b.github.beginLogin.mockResolvedValueOnce(login.started)
  await b.api.beginLogin(never)
  login.approval.reject(new HarnessError('The code expired', 'GITHUB_AUTH_EXPIRED'))
  const f = follow(b.api)
  await expect.poll(() => f.views.at(-1)?.lastError?.code).toBe('GITHUB_AUTH_EXPIRED')
  expect(f.views.at(-1)?.login).toBeUndefined()
  b.github.beginLogin.mockRejectedValueOnce(new HarnessError('unreachable', 'GITHUB_AUTH_REQUEST_FAILED'))
  await expect(b.api.beginLogin(never)).rejects.toMatchObject({
    code: 'sessionSync/failed', details: { reason: 'unreachable', code: 'GITHUB_AUTH_REQUEST_FAILED' },
  })
  await expect.poll(() => f.views.at(-1)?.lastError?.message).toBe('unreachable')
  await f.stop()
})

it('cancels the login in progress and tolerates a cancel without one', async () => {
  const b = fixture()
  await b.api.cancelLogin()
  const login = attempt()
  b.github.beginLogin.mockResolvedValueOnce(login.started)
  await b.api.beginLogin(never)
  const signal = login.complete.mock.calls[0]?.[0]
  await b.api.cancelLogin()
  expect(signal?.aborted).toBe(true)
  login.approval.reject(new Error('aborted'))
  await Promise.resolve()
  const f = follow(b.api)
  await expect.poll(() => f.views.length).toBe(1)
  expect(f.views[0]).toEqual({ signedIn: false, deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false })
  await f.stop()
})

it('plans an upload, counts the sessions that would be pushed, and unlocks automatic sync', async () => {
  const b = fixture()
  await expect(b.api.setAutoSync(true)).rejects.toMatchObject({ code: 'sessionSync/preview-required' })
  const preview: SessionSyncPreview = await b.api.preview(never)
  expect(preview).toEqual({ events: 4, bytes: 900, commits: 1, sessions: 2 })
  b.sync.preview.mockRejectedValueOnce(new HarnessError('push refused', 'SYNC_REMOTE_CONFLICT'))
  await expect(b.api.preview(never)).rejects.toMatchObject({ code: 'sessionSync/failed', details: { code: 'SYNC_REMOTE_CONFLICT' } })
  const f = follow(b.api)
  await expect.poll(() => f.views.at(-1)?.lastError?.code).toBe('SYNC_REMOTE_CONFLICT')
  await f.stop()
})

it('syncs on request and reports a failed pass', async () => {
  const b = fixture()
  await b.api.syncNow(never)
  expect(b.sync.sync).toHaveBeenCalledOnce()
  b.sync.sync.mockRejectedValueOnce(new Error('network down'))
  await expect(b.api.syncNow(never)).rejects.toMatchObject({ code: 'sessionSync/failed', details: { reason: 'network down', code: 'SYNC_FAILED' } })
})

it('stores and clears the passphrase, shows whether it is set, and reports a refusal', async () => {
  const b = fixture()
  const f = follow(b.api)
  await expect.poll(() => f.views.length).toBe(1)
  await b.api.setPassphrase('correct horse', never)
  expect(b.sync.credentials.setPassphrase).toHaveBeenCalledWith('correct horse', expect.any(AbortSignal))
  await expect.poll(() => f.views.at(-1)?.passphraseSet).toBe(true)
  expect(JSON.stringify(f.views)).not.toContain('correct horse')
  await b.api.clearPassphrase()
  await expect.poll(() => f.views.at(-1)?.passphraseSet).toBe(false)
  b.sync.credentials.setPassphrase.mockRejectedValueOnce(new HarnessError('wrong passphrase', 'SYNC_PASSPHRASE_INVALID'))
  await expect(b.api.setPassphrase('another one', never)).rejects.toMatchObject({
    code: 'sessionSync/failed', details: { code: 'SYNC_PASSPHRASE_INVALID' },
  })
  await expect.poll(() => f.views.at(-1)?.lastError?.code).toBe('SYNC_PASSPHRASE_INVALID')
  b.sync.credentials.clearPassphrase.mockRejectedValueOnce(new Error('disk full'))
  await expect(b.api.clearPassphrase()).rejects.toMatchObject({ code: 'sessionSync/failed', details: { reason: 'disk full' } })
  await f.stop()
})

/** Mount the controller behind Loader with a settings stub that writes patches back into its live entry config. */
async function persisted(config: object = {}, withSettings = true) {
  const ctx = new Context(); roots.push(ctx)
  const doubles = fakes()
  ctx.provide('sessionSync', doubles.sync as never)
  ctx.provide('sessionSyncGithub', doubles.github as never)
  ctx.provide('typert', {} as never)
  const live = await liveConfig(ctx, SessionSyncController, { ...POLL, ...config })
  const writes: object[] = []
  const settings = {
    update: vi.fn(async (_entry: string, patch: Record<string, unknown>) => {
      writes.push(patch)
      await live.update(patch)
    }),
  }
  if (withSettings) ctx.provide('settings', settings as never)
  return { ctx, api: ctx.sessionSyncControl, writes, settings, ...doubles }
}

it('saves the automatic sync preference in the profile entry and runs the timer only while it is on', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const b = await persisted()
  await b.api.preview(never)
  b.github.state = ACCOUNT
  await b.api.setAutoSync(true)
  expect(b.writes).toEqual([{ autoSync: true }])
  // Another entry's volatile update re-reads the preference and keeps the one timer.
  b.ctx.emit('loader/volatile-update' as never)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(b.sync.sync).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(b.sync.sync).toHaveBeenCalledTimes(3)
  await b.api.setAutoSync(false)
  expect(b.writes).toEqual([{ autoSync: true }, { autoSync: false }])
  await vi.advanceTimersByTimeAsync(5_000)
  expect(b.sync.sync).toHaveBeenCalledTimes(3)
})

it('skips a timed pass while signed out, does not double a pass in progress, and leaves failures to the status', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const b = await persisted({ autoSync: true })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(b.sync.sync).not.toHaveBeenCalled()
  b.github.state = ACCOUNT
  const running = deferred<Awaited<ReturnType<typeof b.sync.sync>>>()
  b.sync.sync.mockReturnValueOnce(running.promise)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(b.sync.sync).toHaveBeenCalledOnce()
  running.reject(new Error('pass failed'))
  await vi.advanceTimersByTimeAsync(1_000)
  expect(b.sync.sync).toHaveBeenCalledTimes(2)
})

it('starts the timer from the saved preference and stops it when the controller is disposed', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const b = await persisted({ autoSync: true })
  b.github.state = ACCOUNT
  await vi.advanceTimersByTimeAsync(1_000)
  expect(b.sync.sync).toHaveBeenCalledOnce()
  await b.ctx.fiber.dispose()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(b.sync.sync).toHaveBeenCalledOnce()
})

it('refuses to save the preference without the settings service or a profile entry', async () => {
  const b = fixture()
  await b.api.preview(never)
  await expect(b.api.setAutoSync(true)).rejects.toMatchObject({
    code: 'sessionSync/failed', details: { reason: 'Saving automatic sync requires the settings service and a profile entry' },
  })
  const loaded = await persisted({}, false)
  await loaded.api.preview(never)
  await expect(loaded.api.setAutoSync(true)).rejects.toMatchObject({ code: 'sessionSync/failed' })
})

it('turns automatic sync off on sign-out so a later sign-in uploads nothing unseen', async () => {
  const b = await persisted({ autoSync: true })
  b.github.state = ACCOUNT
  await b.api.logout()
  expect(b.writes).toEqual([{ autoSync: false }])
  expect(b.github.logout).toHaveBeenCalledOnce()
  await expect(b.api.setAutoSync(true)).rejects.toMatchObject({ code: 'sessionSync/preview-required' })
  b.settings.update.mockRejectedValueOnce(new Error('disk full'))
  const again = await persisted({ autoSync: true })
  again.settings.update.mockRejectedValueOnce(new Error('disk full'))
  await expect(again.api.logout()).rejects.toMatchObject({ code: 'sessionSync/failed', details: { reason: 'disk full' } })
  expect(again.github.logout).not.toHaveBeenCalled()
})

it('signs out of GitHub, forgets the account and the repository, and reports a refused sign-out', async () => {
  const b = fixture()
  b.github.state = ACCOUNT
  const f = follow(b.api)
  await expect.poll(() => f.views.at(-1)?.repo?.name).toBe(REPO.name)
  await b.api.logout()
  await expect.poll(() => f.views.at(-1)?.signedIn).toBe(false)
  expect(f.views.at(-1)?.account).toBeUndefined()
  b.github.logout.mockRejectedValueOnce(new HarnessError('credential store locked', 'CREDENTIALS_LOCKED'))
  await expect(b.api.logout()).rejects.toMatchObject({ code: 'sessionSync/failed', details: { code: 'CREDENTIALS_LOCKED' } })
  await expect.poll(() => f.views.at(-1)?.lastError?.code).toBe('CREDENTIALS_LOCKED')
  await f.stop()
})

it('abandons a pending login when the controller is disposed', async () => {
  const b = fixture()
  const login = attempt()
  b.github.beginLogin.mockResolvedValueOnce(login.started)
  await b.api.beginLogin(never)
  const signal = login.complete.mock.calls[0]?.[0]
  login.approval.reject(new Error('aborted by disposal'))
  await b.ctx.fiber.dispose()
  expect(signal?.aborted).toBe(true)
})
