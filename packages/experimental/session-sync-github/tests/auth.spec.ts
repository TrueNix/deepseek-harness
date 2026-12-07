import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { expect, it, onTestFinished } from 'vitest'
import { createGithubSignIn, PLUGIN_NAME } from '../src/auth.ts'
import type { DeviceFlowEnvironment } from '../src/device-flow.ts'

/** The address a `fetch` input names. */
function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

const target = { host: 'github.com', clientId: 'Iv1.test', scope: 'repo' }
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })

/** Serves one scripted GitHub: the device endpoints, then `/user` answers from `viewer`. */
/** Knobs of the scripted GitHub that most tests leave alone. */
interface GithubOptions {
  /** Scopes the token endpoint grants. */
  readonly scope?: string
  /** Runs while `/user` is being answered, to model another sign-in finishing at that moment. */
  readonly onUser?: () => Promise<void>
  /** Counts requests to the token endpoint. */
  readonly tokenCalls?: { count: number }
}

function github(viewer: () => Response | Error, repos?: (url: string) => Response, options: GithubOptions = {}): DeviceFlowEnvironment {
  let now = 0
  return {
    fetch: async (input) => {
      const url = urlOf(input)
      if (url.endsWith('/login/device/code')) {
        return json({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 })
      }
      if (url.endsWith('/login/oauth/access_token')) {
        if (options.tokenCalls !== undefined) options.tokenCalls.count += 1
        return json({ access_token: 'gho_secret', scope: options.scope ?? 'repo' })
      }
      if (repos !== undefined && (url.includes('/repos/') || url.includes('/repositories/'))) return repos(url)
      await options.onUser?.()
      const answer = viewer()
      if (answer instanceof Error) throw answer
      return answer
    },
    sleep: async (ms) => { now += ms },
    now: () => now,
  }
}

async function setup(environment: DeviceFlowEnvironment) {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-github-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  return { root, credentials: ctx.credentials, signIn: createGithubSignIn(ctx.credentials, target, environment, 'sessions'), file: join(root, '.credentials.yaml') }
}

it('signs in through the device flow and keeps the token only in the credential record', async () => {
  const { signIn, file } = await setup(github(() => json({ login: 'octo', id: 5 })))
  expect(await signIn.status()).toEqual({ signedIn: false })
  expect(await signIn.token()).toBeUndefined()

  const attempt = await signIn.beginLogin()
  expect(attempt.userCode).toBe('ABCD-1234')
  expect(attempt.verificationUri).toBe('https://github.com/login/device')
  expect(attempt.expiresAt).toBe(900_000)
  expect(await attempt.complete()).toEqual({ login: 'octo', scope: 'repo', host: 'github.com' })

  expect(await signIn.token()).toBe('gho_secret')
  const status = await signIn.status()
  expect(status).toEqual({ signedIn: true, account: { login: 'octo', scope: 'repo', host: 'github.com' } })
  expect(JSON.stringify(status)).not.toContain('gho_secret')
  expect(await readFile(file, 'utf8')).toContain(`${PLUGIN_NAME}/github-token`)
})

it('clears the sign-in on logout and tolerates logging out twice', async () => {
  const { signIn } = await setup(github(() => json({ login: 'octo', id: 5 })))
  await (await signIn.beginLogin()).complete()
  await signIn.logout()
  expect(await signIn.token()).toBeUndefined()
  await signIn.logout()
})

it('removes a token GitHub no longer accepts but keeps it while GitHub is unreachable or limiting requests', async () => {
  let viewer: () => Response | Error = () => json({ login: 'octo', id: 5 })
  const { signIn } = await setup(github(() => viewer()))
  await (await signIn.beginLogin()).complete()

  viewer = () => new Error('offline')
  await expect(signIn.status()).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
  expect(await signIn.token()).toBe('gho_secret')

  viewer = () => json({}, 403)
  await expect(signIn.status()).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
  expect(await signIn.token()).toBe('gho_secret')

  viewer = () => json({}, 401)
  expect(await signIn.status()).toEqual({ signedIn: false })
  expect(await signIn.token()).toBeUndefined()
})

it('stores nothing when the account lookup fails after approval', async () => {
  const { signIn } = await setup(github(() => json({}, 502)))
  await expect((await signIn.beginLogin()).complete()).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
  expect(await signIn.token()).toBeUndefined()
})

it('ignores a record that another host or an invalid payload left behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-github-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  const key = credentialKey(PLUGIN_NAME, 'github-token')
  const signIn = createGithubSignIn(ctx.credentials, target, github(() => json({ login: 'octo', id: 5 })), 'sessions')

  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { token: 't', login: 'a', scope: '', host: 'ghe.example.com' } }))
  expect(await signIn.token()).toBeUndefined()
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { nonsense: true } }))
  expect(await signIn.token()).toBeUndefined()
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: 'k' }))
  expect(await signIn.token()).toBeUndefined()
})

it('finds the repository and confirms it stays private, using the stored sign-in', async () => {
  const seen: string[] = []
  const marker = Buffer.from('{"app":"deepseek-harness-session-sync"}').toString('base64')
  const environment = github(() => json({ login: 'octo', id: 5 }), (url) => {
    seen.push(url)
    if (url.endsWith('/contents/.dsh-session-sync.json')) return json({ encoding: 'base64', content: marker })
    return json({
      id: 7, name: 'sessions', private: true, fork: false, description: null, default_branch: 'main',
      html_url: 'https://github.com/octo/sessions', owner: { login: 'octo', id: 5, type: 'User' },
    })
  })
  const { signIn } = await setup(environment)
  await (await signIn.beginLogin()).complete()
  const repo = await signIn.ensureRepo()
  expect(repo).toMatchObject({ owner: 'octo', name: 'sessions', ownerId: 5, created: false })
  expect(seen[0]).toBe('https://api.github.com/repos/octo/sessions')
  await signIn.assertRepoPrivate(repo)
  expect(seen[seen.length - 1]).toBe('https://api.github.com/repositories/7')
})

it('refuses repository operations while signed out', async () => {
  const { signIn } = await setup(github(() => json({ login: 'octo', id: 5 })))
  const repo = { owner: 'octo', name: 'sessions', id: 7, ownerId: 5, defaultBranch: 'main', url: 'u', created: false }
  await expect(signIn.ensureRepo()).rejects.toMatchObject({ code: 'GITHUB_REPO_NOT_SIGNED_IN' })
  await expect(signIn.assertRepoPrivate(repo)).rejects.toMatchObject({ code: 'GITHUB_REPO_NOT_SIGNED_IN' })
})

it('stores nothing when GitHub grants fewer scopes than requested', async () => {
  const { signIn } = await setup(github(() => json({ login: 'octo', id: 5 }), undefined, { scope: 'read:user' }))
  const error = await (await signIn.beginLogin()).complete().then(() => undefined, (reason: unknown) => reason)
  expect(error).toMatchObject({ code: 'GITHUB_AUTH_REJECTED' })
  expect((error as Error).message).toContain('missing repo')
  expect(await signIn.token()).toBeUndefined()
})

it('accepts a comma-separated grant that includes every requested scope', async () => {
  const { signIn } = await setup(github(() => json({ login: 'octo', id: 5 }), undefined, { scope: 'read:user,repo' }))
  expect(await (await signIn.beginLogin()).complete()).toMatchObject({ login: 'octo', scope: 'read:user,repo' })
})

it('polls one device code once, however often the attempt is completed', async () => {
  const tokenCalls = { count: 0 }
  const { signIn } = await setup(github(() => json({ login: 'octo', id: 5 }), undefined, { tokenCalls }))
  const attempt = await signIn.beginLogin()
  await Promise.all([attempt.complete(), attempt.complete()])
  await attempt.complete()
  expect(tokenCalls.count).toBe(1)
})

it('follows an account rename and keeps a sign-in that finished while the check was running', async () => {
  let viewer: () => Response | Error = () => json({ login: 'octo', id: 5 })
  const { signIn, credentials } = await setup(github(() => viewer()))
  await (await signIn.beginLogin()).complete()

  viewer = () => json({ login: 'renamed', id: 5 })
  expect(await signIn.status()).toEqual({ signedIn: true, account: { login: 'renamed', scope: 'repo', host: 'github.com' } })
  expect(await signIn.status()).toMatchObject({ account: { login: 'renamed' } })

  // A second sign-in replaces the record while the first token is being checked and found invalid or renamed.
  const key = credentialKey(PLUGIN_NAME, 'github-token')
  const replacement = { token: 'newer', login: 'octo', userId: 5, scope: 'repo', host: 'github.com' }
  const environment = github(() => viewer(), undefined, {
    onUser: async () => { await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: replacement })) },
  })
  const racing = createGithubSignIn(credentials, target, environment, 'sessions')
  viewer = () => json({}, 401)
  expect(await racing.status()).toEqual({ signedIn: false })
  expect(await racing.token()).toBe('newer')
  viewer = () => json({ login: 'renamed-again', id: 5 })
  await racing.status()
  expect(await racing.token()).toBe('newer')

  // The record was replaced by something that is not a grant, or removed, while the rename was being applied.
  const replaced = createGithubSignIn(credentials, target, github(() => viewer(), undefined, {
    onUser: async () => { await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'api-key', key: 'k' })) },
  }), 'sessions')
  await replaced.status()
  expect(await replaced.token()).toBeUndefined()
  const emptied = createGithubSignIn(credentials, target, github(() => viewer()), 'sessions')
  await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: { ...replacement, login: 'octo' } }))
  await emptied.status()
  expect(await emptied.token()).toBe('newer')
  const removed = createGithubSignIn(credentials, target, github(() => viewer(), undefined, {
    onUser: () => credentials.deleteRecord(key),
  }), 'sessions')
  await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: { ...replacement, login: 'octo' } }))
  await removed.status()
  expect(await removed.token()).toBeUndefined()
  const corrupted = createGithubSignIn(credentials, target, github(() => viewer(), undefined, {
    onUser: async () => { await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: { nonsense: true } })) },
  }), 'sessions')
  await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: { ...replacement, login: 'octo' } }))
  await corrupted.status()
  expect(await corrupted.token()).toBeUndefined()
})

it('looks the repository up under the login GitHub reports now, not the stored one', async () => {
  const seen: string[] = []
  let login = 'octo'
  const environment = github(() => json({ login, id: 5 }), (url) => {
    seen.push(url)
    return json({ message: 'Not Found' }, 404)
  })
  const { signIn } = await setup(environment)
  await (await signIn.beginLogin()).complete()
  login = 'renamed'
  await expect(signIn.ensureRepo()).rejects.toBeInstanceOf(Error)
  expect(seen[0]).toBe('https://api.github.com/repos/renamed/sessions')
})
