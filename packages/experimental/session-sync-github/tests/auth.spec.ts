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
function github(viewer: () => Response | Error): DeviceFlowEnvironment {
  let now = 0
  return {
    fetch: async (input) => {
      const url = urlOf(input)
      if (url.endsWith('/login/device/code')) {
        return json({ device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 })
      }
      if (url.endsWith('/login/oauth/access_token')) return json({ access_token: 'gho_secret', scope: 'repo' })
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
  return { root, signIn: createGithubSignIn(ctx.credentials, target, environment), file: join(root, '.credentials.yaml') }
}

it('signs in through the device flow and keeps the token only in the credential record', async () => {
  const { signIn, file } = await setup(github(() => json({ login: 'octo' })))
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
  const { signIn } = await setup(github(() => json({ login: 'octo' })))
  await (await signIn.beginLogin()).complete()
  await signIn.logout()
  expect(await signIn.token()).toBeUndefined()
  await signIn.logout()
})

it('removes a token GitHub no longer accepts but keeps it while GitHub is unreachable', async () => {
  let viewer: () => Response | Error = () => json({ login: 'octo' })
  const { signIn } = await setup(github(() => viewer()))
  await (await signIn.beginLogin()).complete()

  viewer = () => new Error('offline')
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
  const signIn = createGithubSignIn(ctx.credentials, target, github(() => json({ login: 'octo' })))

  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { token: 't', login: 'a', scope: '', host: 'ghe.example.com' } }))
  expect(await signIn.token()).toBeUndefined()
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'grant', payload: { nonsense: true } }))
  expect(await signIn.token()).toBeUndefined()
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: 'k' }))
  expect(await signIn.token()).toBeUndefined()
})
