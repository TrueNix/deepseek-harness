import { describe, expect, it } from 'vitest'
import {
  fetchViewerLogin, GithubAuthError, pollAccessToken, requestDeviceCode,
} from '../src/device-flow.ts'
import type { DeviceFlowEnvironment, DeviceFlowTarget } from '../src/device-flow.ts'

/** The address a `fetch` input names. */
function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

/** The form body of a recorded request. */
function bodyText(init: RequestInit | undefined): string {
  return init?.body instanceof URLSearchParams ? init.body.toString() : ''
}

/** Assert a rejection's code and, when given, that its message matches. */
async function expectFailure(promise: Promise<unknown>, code: string, message?: RegExp): Promise<void> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(GithubAuthError)
  expect(error).toMatchObject({ code })
  if (message !== undefined) expect((error as GithubAuthError).message).toMatch(message)
}

const target: DeviceFlowTarget = { host: 'github.com', clientId: 'Iv1.test', scope: 'repo' }

/** One request the fake `fetch` received. */
interface Call { readonly url: string; readonly init: RequestInit | undefined }

/** Environment that answers from a script and counts virtual time instead of waiting. */
/** A scripted environment and what it recorded. */
interface Scripted {
  readonly environment: DeviceFlowEnvironment
  readonly calls: Call[]
  readonly sleeps: number[]
  readonly clock: { now: number }
}

function scripted(responses: Array<Response | Error>): Scripted {
  const calls: Call[] = []
  const sleeps: number[] = []
  const clock = { now: 1_000_000 }
  const environment: DeviceFlowEnvironment = {
    fetch: async (input, init) => {
      calls.push({ url: urlOf(input), init })
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected request')
      if (next instanceof Error) throw next
      return next
    },
    sleep: async (ms, signal) => {
      if (signal?.aborted === true) throw signal.reason
      sleeps.push(ms)
      clock.now += ms
    },
    now: () => clock.now,
  }
  return { environment, calls, sleeps, clock }
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })

const codeBody = { device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }

describe('requestDeviceCode', () => {
  it('posts the client id and scope and converts the expiry to an absolute time', async () => {
    const { environment, calls, clock } = scripted([json(codeBody)])
    const code = await requestDeviceCode(target, environment)
    expect(code).toEqual({
      deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device',
      expiresAt: clock.now + 900_000, intervalSeconds: 5,
    })
    expect(calls[0]?.url).toBe('https://github.com/login/device/code')
    expect(bodyText(calls[0]?.init)).toBe('client_id=Iv1.test&scope=repo')
  })

  it('defaults the interval to five seconds and uses the Enterprise host', async () => {
    const { environment, calls } = scripted([json({ ...codeBody, interval: undefined })])
    const code = await requestDeviceCode({ ...target, host: 'ghe.example.com' }, environment)
    expect(code.intervalSeconds).toBe(5)
    expect(calls[0]?.url).toBe('https://ghe.example.com/login/device/code')
  })

  it('reports the error GitHub names for a refused client id', async () => {
    const { environment } = scripted([json({ error: 'device_flow_disabled' })])
    await expectFailure(requestDeviceCode(target, environment), 'GITHUB_AUTH_REJECTED', /device_flow_disabled/)
  })

  it('reports a response without an error field as unexpected fields', async () => {
    const { environment } = scripted([json({ nope: 1 })])
    await expectFailure(requestDeviceCode(target, environment), 'GITHUB_AUTH_REJECTED', /unexpected response fields/)
  })

  it('maps transport, HTTP status, and JSON failures to coded errors', async () => {
    await expect(requestDeviceCode(target, scripted([new Error('offline')]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
    await expect(requestDeviceCode(target, scripted([json({}, 500)]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
    await expect(requestDeviceCode(target, scripted([new Response('<html>')]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_BAD_RESPONSE' })
  })

  it('reports an aborted request as cancelled and passes the signal to fetch', async () => {
    const controller = new AbortController()
    const { environment, calls } = scripted([json(codeBody)])
    await requestDeviceCode(target, environment, controller.signal)
    expect(calls[0]?.init?.signal).toBe(controller.signal)
    controller.abort()
    const aborted = scripted([new Error('aborted')])
    await expect(requestDeviceCode(target, aborted.environment, controller.signal)).rejects.toMatchObject({ code: 'GITHUB_AUTH_ABORTED' })
  })
})

describe('pollAccessToken', () => {
  const issued = (clockNow: number, intervalSeconds = 5, ttl = 900): Parameters<typeof pollAccessToken>[1] => ({
    deviceCode: 'dc', userCode: 'u', verificationUri: 'v', expiresAt: clockNow + ttl * 1000, intervalSeconds,
  })

  it('waits the interval between pending answers and returns the granted token', async () => {
    const { environment, sleeps, clock, calls } = scripted([json({ error: 'authorization_pending' }), json({ access_token: 'tok', scope: 'repo' })])
    const grant = await pollAccessToken(target, issued(clock.now), environment)
    expect(grant).toEqual({ accessToken: 'tok', scope: 'repo' })
    expect(sleeps).toEqual([5000, 5000])
    expect(bodyText(calls[0]?.init)).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code')
  })

  it('defaults a missing granted scope to empty text', async () => {
    const { environment, clock } = scripted([json({ access_token: 'tok' })])
    expect(await pollAccessToken(target, issued(clock.now), environment)).toEqual({ accessToken: 'tok', scope: '' })
  })

  it('slows down to the interval GitHub names, or by five seconds without one', async () => {
    const named = scripted([json({ error: 'slow_down', interval: 20 }), json({ access_token: 't' })])
    await pollAccessToken(target, issued(named.clock.now), named.environment)
    expect(named.sleeps).toEqual([5000, 20_000])
    const unnamed = scripted([json({ error: 'slow_down' }), json({ access_token: 't' })])
    await pollAccessToken(target, issued(unnamed.clock.now), unnamed.environment)
    expect(unnamed.sleeps).toEqual([5000, 10_000])
  })

  it('stops at the expiry time without another request', async () => {
    const { environment, clock, calls } = scripted([json({ error: 'authorization_pending' })])
    await expect(pollAccessToken(target, issued(clock.now, 5, 5), environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_EXPIRED' })
    expect(calls).toHaveLength(1)
  })

  it('maps the terminal GitHub errors to codes', async () => {
    const run = (error: string) => {
      const { environment, clock } = scripted([json({ error })])
      return pollAccessToken(target, issued(clock.now), environment)
    }
    await expect(run('expired_token')).rejects.toMatchObject({ code: 'GITHUB_AUTH_EXPIRED' })
    await expect(run('access_denied')).rejects.toMatchObject({ code: 'GITHUB_AUTH_DENIED' })
    await expectFailure(run('incorrect_device_code'), 'GITHUB_AUTH_REJECTED', /incorrect_device_code/)
  })

  it('rejects an unrecognised token response', async () => {
    const { environment, clock } = scripted([json({ weird: true })])
    await expect(pollAccessToken(target, issued(clock.now), environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_BAD_RESPONSE' })
  })

  it('reports cancellation raised while sleeping', async () => {
    const controller = new AbortController()
    controller.abort(new Error('stop'))
    const { environment, clock } = scripted([])
    const error = await pollAccessToken(target, issued(clock.now), environment, controller.signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GithubAuthError)
    expect(error).toMatchObject({ code: 'GITHUB_AUTH_ABORTED' })
  })
})

describe('fetchViewerLogin', () => {
  it('reads the login with a bearer token, using the public API host', async () => {
    const { environment, calls } = scripted([json({ login: 'octo' })])
    expect(await fetchViewerLogin('github.com', 'tok', environment)).toBe('octo')
    expect(calls[0]?.url).toBe('https://api.github.com/user')
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer tok')
  })

  it('uses /api/v3 on an Enterprise host and forwards the signal', async () => {
    const controller = new AbortController()
    const { environment, calls } = scripted([json({ login: 'octo' })])
    await fetchViewerLogin('ghe.example.com', 'tok', environment, controller.signal)
    expect(calls[0]?.url).toBe('https://ghe.example.com/api/v3/user')
    expect(calls[0]?.init?.signal).toBe(controller.signal)
  })

  it('maps an unaccepted token, other statuses, transport failures, and bad bodies to coded errors', async () => {
    await expect(fetchViewerLogin('github.com', 't', scripted([json({}, 401)]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_REJECTED' })
    await expect(fetchViewerLogin('github.com', 't', scripted([json({}, 403)]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_REJECTED' })
    await expect(fetchViewerLogin('github.com', 't', scripted([json({}, 502)]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
    await expect(fetchViewerLogin('github.com', 't', scripted([new Error('offline')]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_REQUEST_FAILED' })
    await expect(fetchViewerLogin('github.com', 't', scripted([new Response('nope')]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_BAD_RESPONSE' })
    await expect(fetchViewerLogin('github.com', 't', scripted([json({ id: 1 })]).environment)).rejects.toMatchObject({ code: 'GITHUB_AUTH_BAD_RESPONSE' })
  })
})
