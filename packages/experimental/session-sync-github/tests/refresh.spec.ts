import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createGithubSignIn, PLUGIN_NAME } from '../src/auth.ts'
import { refreshAccessToken } from '../src/device-flow.ts'
import type { DeviceFlowEnvironment } from '../src/device-flow.ts'

const target = { host: 'github.com', clientId: 'Iv1.test', scope: 'repo' }
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })
const urlOf = (input: RequestInfo | URL): string => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)

/** A GitHub that issues 8 hour tokens with refresh tokens and records what each token request asked for. */
function expiringGithub(refresh: (form: URLSearchParams) => Response | Promise<Response>) {
  const clock = { now: 0 }
  const forms: URLSearchParams[] = []
  const environment: DeviceFlowEnvironment = {
    fetch: async (input, init) => {
      const url = urlOf(input)
      if (url.endsWith('/login/device/code')) {
        return json({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 })
      }
      if (url.endsWith('/login/oauth/access_token')) {
        const form = new URLSearchParams(init?.body as URLSearchParams)
        forms.push(form)
        if (form.get('grant_type') === 'refresh_token') return await refresh(form)
        return json({ access_token: 'gho_first', scope: 'repo', refresh_token: 'ghr_first', expires_in: 28_800 })
      }
      return json({ login: 'octo', id: 5 })
    },
    sleep: (ms) => { clock.now += ms; return Promise.resolve() },
    now: () => clock.now,
  }
  return { environment, clock, forms }
}

async function setup(environment: DeviceFlowEnvironment) {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-refresh-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  return { credentials: ctx.credentials, signIn: createGithubSignIn(ctx.credentials, target, environment, 'sessions') }
}

const nextGrant = (suffix: string): Response => json({
  access_token: `gho_${suffix}`, scope: 'repo', refresh_token: `ghr_${suffix}`, expires_in: 28_800,
})

describe('expiring tokens', () => {
  it('keeps using a token that is not near its expiry', async () => {
    const github = expiringGithub(() => nextGrant('second'))
    const { signIn } = await setup(github.environment)
    await (await signIn.beginLogin()).complete()
    github.clock.now += 3 * 3_600_000
    expect(await signIn.token()).toBe('gho_first')
    expect(github.forms.map(form => form.get('grant_type'))).toEqual(['urn:ietf:params:oauth:grant-type:device_code'])
  })

  it('renews the token shortly before it expires, without a client secret, and keeps the new refresh token', async () => {
    const github = expiringGithub(() => nextGrant('second'))
    const { signIn } = await setup(github.environment)
    await (await signIn.beginLogin()).complete()
    github.clock.now += 28_800_000 - 30_000
    expect(await signIn.token()).toBe('gho_second')
    const refreshForm = github.forms.at(-1)
    expect(Object.fromEntries(refreshForm ?? [])).toEqual({ client_id: 'Iv1.test', grant_type: 'refresh_token', refresh_token: 'ghr_first' })
    // The next expiry is counted from the renewal, so the new token is kept for hours.
    github.clock.now += 3_600_000
    expect(await signIn.token()).toBe('gho_second')
    expect(github.forms).toHaveLength(2)
    expect(await signIn.status()).toMatchObject({ signedIn: true })
  })

  it('shares one refresh between concurrent callers, because a refresh token works once', async () => {
    const github = expiringGithub(() => nextGrant('second'))
    const { signIn } = await setup(github.environment)
    await (await signIn.beginLogin()).complete()
    github.clock.now += 28_800_000
    expect(await Promise.all([signIn.token(), signIn.token(), signIn.status().then(status => status.signedIn)]))
      .toEqual(['gho_second', 'gho_second', true])
    expect(github.forms.filter(form => form.get('grant_type') === 'refresh_token')).toHaveLength(1)
  })

  it('signs out when GitHub refuses the refresh token, and keeps the sign-in while GitHub is unreachable', async () => {
    let answer: () => Response | Promise<Response> = () => { throw new Error('offline') }
    const github = expiringGithub(() => answer())
    const { signIn } = await setup(github.environment)
    await (await signIn.beginLogin()).complete()
    github.clock.now += 28_800_000
    await expect(signIn.token()).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
    answer = () => json({ error: 'bad_refresh_token' })
    expect(await signIn.token()).toBeUndefined()
    expect(await signIn.status()).toEqual({ signedIn: false })
  })

  it('reads the record another process renewed instead of deleting it when its own refresh was refused', async () => {
    const { credentials, signIn } = await setup(expiringGithub(() => json({ error: 'bad_refresh_token' })).environment)
    const github = expiringGithub(async () => {
      // Another process renewed first: its refresh invalidated ours, and it rewrote the record meanwhile.
      await credentials.modifyRecord(credentialKey(PLUGIN_NAME, 'github-token'), () => Promise.resolve({
        kind: 'grant',
        payload: { token: 'gho_other', login: 'octo', userId: 5, scope: 'repo', host: 'github.com', refreshToken: 'ghr_other', expiresAt: 99_999_999_999 },
      }))
      return json({ error: 'bad_refresh_token' })
    })
    const shared = createGithubSignIn(credentials, target, github.environment, 'sessions')
    await (await shared.beginLogin()).complete()
    github.clock.now += 28_800_000
    expect(await shared.token()).toBe('gho_other')
    expect(await signIn.token()).toBe('gho_other')
  })

  it('does not overwrite a record another process renewed while its own refresh succeeded', async () => {
    const holder: { credentials?: Awaited<ReturnType<typeof setup>>['credentials'] } = {}
    const github = expiringGithub(async () => {
      await holder.credentials?.modifyRecord(credentialKey(PLUGIN_NAME, 'github-token'), () => Promise.resolve({
        kind: 'grant',
        payload: { token: 'gho_other', login: 'octo', userId: 5, scope: 'repo', host: 'github.com', refreshToken: 'ghr_other', expiresAt: 99_999_999_999 },
      }))
      return nextGrant('second')
    })
    const { credentials, signIn } = await setup(github.environment)
    holder.credentials = credentials
    await (await signIn.beginLogin()).complete()
    github.clock.now += 28_800_000
    expect(await signIn.token()).toBe('gho_other')
  })

  it('does not bring a sign-in back when the user signed out during the refresh', async () => {
    const holder: { credentials?: Awaited<ReturnType<typeof setup>>['credentials'] } = {}
    const github = expiringGithub(async () => {
      await holder.credentials?.deleteRecord(credentialKey(PLUGIN_NAME, 'github-token'))
      return nextGrant('second')
    })
    const { credentials, signIn } = await setup(github.environment)
    holder.credentials = credentials
    await (await signIn.beginLogin()).complete()
    github.clock.now += 28_800_000
    expect(await signIn.token()).toBeUndefined()
  })

  it('stores a grant without a new scope or refresh fields as it is', async () => {
    const github = expiringGithub(() => json({ access_token: 'gho_second', scope: '' }))
    const { signIn } = await setup(github.environment)
    await (await signIn.beginLogin()).complete()
    github.clock.now += 28_800_000
    expect(await signIn.token()).toBe('gho_second')
    expect(await signIn.status()).toMatchObject({ signedIn: true, account: { scope: 'repo' } })
  })
})

describe('refreshAccessToken', () => {
  const environment = (body: unknown, status = 200): DeviceFlowEnvironment => ({
    fetch: () => Promise.resolve(json(body, status)), sleep: () => Promise.resolve(), now: () => 1000,
  })

  it('returns the renewed grant', async () => {
    expect(await refreshAccessToken(target, 'ghr', environment({ access_token: 'a', scope: 'repo', refresh_token: 'r', expires_in: 10 })))
      .toEqual({ accessToken: 'a', scope: 'repo', refreshToken: 'r', expiresAt: 11_000 })
  })

  it('rejects an error answer and an answer it cannot read', async () => {
    await expect(refreshAccessToken(target, 'ghr', environment({ error: 'bad_refresh_token' }))).rejects.toMatchObject({ code: 'GITHUB_AUTH_REJECTED' })
    await expect(refreshAccessToken(target, 'ghr', environment({ unexpected: true }))).rejects.toMatchObject({ code: 'GITHUB_AUTH_BAD_RESPONSE' })
  })
})
