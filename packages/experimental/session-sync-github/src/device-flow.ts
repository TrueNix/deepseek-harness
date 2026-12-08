/**
 * GitHub OAuth device flow: request a user code, poll for the access token, and read the signed-in login.
 * Every function takes its `fetch` and `sleep`, so the flow runs without network access or real delays in tests.
 *
 * @module @deepseek-ai/dsh-session-sync-github/device-flow
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import z from 'zod'

/** Failure codes of {@link GithubAuthError}. */
export type GithubAuthErrorCode =
  | 'GITHUB_AUTH_REQUEST_FAILED'
  | 'GITHUB_AUTH_BAD_RESPONSE'
  | 'GITHUB_AUTH_EXPIRED'
  | 'GITHUB_AUTH_DENIED'
  | 'GITHUB_AUTH_ABORTED'
  | 'GITHUB_AUTH_REJECTED'

/** A device-flow step that failed; route on `code`, which is stable, not on the message. */
export class GithubAuthError extends HarnessError {}

/**
 * Create a {@link GithubAuthError} whose code is one of {@link GithubAuthErrorCode}.
 * @param message - readable text.
 * @param code - stable failure class.
 * @param options - chained cause.
 * @returns the error.
 */
function authError(message: string, code: GithubAuthErrorCode, options?: ErrorOptions): GithubAuthError {
  return new GithubAuthError(message, code, options)
}

/** Network and clock access of one device-flow run. */
export interface DeviceFlowEnvironment {
  /** HTTP client; the production value is the global `fetch`. */
  readonly fetch: typeof fetch
  /** Resolves after `ms`; rejects with the signal's reason when `signal` aborts first. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Current epoch milliseconds. */
  readonly now: () => number
}

/** What one device-flow run is signing in to. */
export interface DeviceFlowTarget {
  /** GitHub host name: `github.com` or a GitHub Enterprise Server host. */
  readonly host: string
  /** Client id of the registered GitHub OAuth app. */
  readonly clientId: string
  /** Space-separated OAuth scopes to request. */
  readonly scope: string
}

/** The code the user types at the verification address. */
export interface DeviceCode {
  /** Secret handle the poll sends; never shown to the user. */
  readonly deviceCode: string
  /** Short code the user enters on GitHub. */
  readonly userCode: string
  /** Address where the user enters the code. */
  readonly verificationUri: string
  /** Epoch milliseconds after which GitHub rejects the code. */
  readonly expiresAt: number
  /** Seconds GitHub asks the poll to wait between requests. */
  readonly intervalSeconds: number
}

/** The token a finished sign-in yields. */
export interface AccessGrant {
  /** OAuth access token. */
  readonly accessToken: string
  /** Space-separated scopes GitHub granted, which can be narrower than requested. */
  readonly scope: string
  /** Token that renews the access token, present only when the app issues expiring tokens. */
  readonly refreshToken?: string
  /** Epoch milliseconds when the access token expires, present only when the app issues expiring tokens. */
  readonly expiresAt?: number
}

const deviceCodeSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().min(1),
  expires_in: z.number().positive(),
  interval: z.number().positive().default(5),
})

const tokenSchema = z.union([
  z.object({
    access_token: z.string().min(1),
    scope: z.string().default(''),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().positive().optional(),
  }),
  z.object({ error: z.string(), interval: z.number().positive().optional() }),
])

const viewerSchema = z.object({ login: z.string().min(1), id: z.number() })

/** Seconds added to the poll interval when GitHub answers `slow_down`, as RFC 8628 requires. */
const SLOW_DOWN_STEP_SECONDS = 5

/** Shortest poll interval, so a hostile or broken host cannot make the poll a tight loop. */
const MIN_INTERVAL_SECONDS = 1

/**
 * Build the web address of the GitHub OAuth endpoints for a host.
 * @param host - GitHub host name.
 * @param path - absolute path below the host.
 * @returns HTTPS URL.
 */
function webUrl(host: string, path: string): string {
  return `https://${host}${path}`
}

/**
 * Build the REST API address for a host: `api.github.com`, or `/api/v3` on Enterprise Server.
 * @param host - GitHub host name.
 * @param path - absolute API path.
 * @returns HTTPS URL.
 */
export function apiUrl(host: string, path: string): string {
  return host === 'github.com' ? `https://api.github.com${path}` : `https://${host}/api/v3${path}`
}

/**
 * Tell whether an address is an HTTPS address on the configured host.
 * @param address - address GitHub supplied, shown to the user to open.
 * @param host - configured GitHub host name.
 * @returns true when opening it stays on the host.
 */
function isHostAddress(address: string, host: string): boolean {
  try {
    const url = new URL(address)
    return url.protocol === 'https:' && url.host.toLowerCase() === host.toLowerCase()
  } catch (error) {
    void error // An address that does not parse is not a host address.
    return false
  }
}

/**
 * POST a form and read a JSON object, mapping transport and parse failures to {@link GithubAuthError}.
 * @param environment - fetch provider.
 * @param url - request address.
 * @param form - form fields.
 * @param signal - cancellation.
 * @returns the parsed JSON value, which the caller validates.
 */
async function postForm(
  environment: DeviceFlowEnvironment, url: string, form: Record<string, string>, signal?: AbortSignal,
): Promise<unknown> {
  let response: Response
  try {
    response = await environment.fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
      // A redirect would replay the device code to another origin.
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted === true) throw authError('GitHub sign-in was cancelled.', 'GITHUB_AUTH_ABORTED', { cause: error })
    throw authError(`Could not reach ${url}.`, 'GITHUB_AUTH_REQUEST_FAILED', { cause: error })
  }
  if (!response.ok) {
    throw authError(`${url} answered HTTP ${response.status}.`, 'GITHUB_AUTH_REQUEST_FAILED')
  }
  try {
    return await response.json()
  } catch (error) {
    throw authError(`${url} did not return JSON.`, 'GITHUB_AUTH_BAD_RESPONSE', { cause: error })
  }
}

/**
 * Ask GitHub for a device code.
 * @param target - host, client id, and scope.
 * @param environment - network and clock.
 * @param signal - cancellation.
 * @returns the code to show the user.
 * @throws GithubAuthError when GitHub is unreachable, refuses the client id, or answers unexpected fields.
 */
export async function requestDeviceCode(
  target: DeviceFlowTarget, environment: DeviceFlowEnvironment, signal?: AbortSignal,
): Promise<DeviceCode> {
  const json = await postForm(
    environment, webUrl(target.host, '/login/device/code'), { client_id: target.clientId, scope: target.scope }, signal,
  )
  const parsed = deviceCodeSchema.safeParse(json)
  if (!parsed.success) {
    const reason = typeof json === 'object' && json !== null && 'error' in json ? String(json.error) : 'unexpected response fields'
    throw authError(`GitHub did not issue a device code: ${reason}.`, 'GITHUB_AUTH_REJECTED')
  }
  if (!isHostAddress(parsed.data.verification_uri, target.host)) {
    throw authError(`GitHub answered a verification address outside ${target.host}.`, 'GITHUB_AUTH_BAD_RESPONSE')
  }
  return {
    deviceCode: parsed.data.device_code,
    userCode: parsed.data.user_code,
    verificationUri: parsed.data.verification_uri,
    expiresAt: environment.now() + parsed.data.expires_in * 1000,
    intervalSeconds: Math.max(parsed.data.interval, MIN_INTERVAL_SECONDS),
  }
}

/**
 * Poll until the user approves, denies, or the code expires.
 * @param target - host, client id, and scope.
 * @param code - the device code from {@link requestDeviceCode}.
 * @param environment - network and clock.
 * @param signal - cancellation.
 * @returns the granted token.
 * Network failures and server errors while waiting are retried until the code expires.
 * @throws GithubAuthError `GITHUB_AUTH_EXPIRED` when the code lapses, `GITHUB_AUTH_DENIED` when the user declines,
 *   `GITHUB_AUTH_ABORTED` on cancellation, and `GITHUB_AUTH_REJECTED` for any other GitHub error.
 */
export async function pollAccessToken(
  target: DeviceFlowTarget, code: DeviceCode, environment: DeviceFlowEnvironment, signal?: AbortSignal,
): Promise<AccessGrant> {
  let intervalSeconds = code.intervalSeconds
  for (;;) {
    if (environment.now() >= code.expiresAt) {
      throw authError('The GitHub sign-in code expired before it was approved.', 'GITHUB_AUTH_EXPIRED')
    }
    try {
      await environment.sleep(intervalSeconds * 1000, signal)
    } catch (error) {
      throw authError('GitHub sign-in was cancelled.', 'GITHUB_AUTH_ABORTED', { cause: error })
    }
    let json: unknown
    try {
      json = await postForm(environment, webUrl(target.host, '/login/oauth/access_token'), {
        client_id: target.clientId,
        device_code: code.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }, signal)
    } catch (error) {
      // A network failure or 5xx during the wait ends only this poll; the expiry check above bounds the retries.
      if (error instanceof GithubAuthError && error.code === 'GITHUB_AUTH_REQUEST_FAILED') continue
      throw error
    }
    const parsed = tokenSchema.safeParse(json)
    if (!parsed.success) throw authError('GitHub answered an unexpected token response.', 'GITHUB_AUTH_BAD_RESPONSE')
    if ('access_token' in parsed.data) return grantOf(parsed.data, environment.now())
    const { error, interval } = parsed.data
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') {
      intervalSeconds = Math.max(intervalSeconds + SLOW_DOWN_STEP_SECONDS, interval ?? 0)
      continue
    }
    if (error === 'expired_token') {
      throw authError('The GitHub sign-in code expired before it was approved.', 'GITHUB_AUTH_EXPIRED')
    }
    if (error === 'access_denied') throw authError('GitHub sign-in was declined.', 'GITHUB_AUTH_DENIED')
    throw authError(`GitHub rejected the sign-in: ${error}.`, 'GITHUB_AUTH_REJECTED')
  }
}

/**
 * Build the grant from a successful token response.
 * @param data - the validated response.
 * @param now - epoch milliseconds when the response arrived.
 * @returns the grant, carrying the refresh fields only when GitHub sent them.
 */
function grantOf(
  data: { access_token: string; scope: string; refresh_token?: string | undefined; expires_in?: number | undefined },
  now: number,
): AccessGrant {
  return {
    accessToken: data.access_token,
    scope: data.scope,
    ...(data.refresh_token === undefined ? {} : { refreshToken: data.refresh_token }),
    ...(data.expires_in === undefined ? {} : { expiresAt: now + data.expires_in * 1000 }),
  }
}

/**
 * Renew an expiring access token. A refresh token works once: GitHub invalidates it and the old access token.
 * @param target - host and client id; a device-flow token needs no client secret.
 * @param refreshToken - the refresh token from the previous grant.
 * @param environment - network and clock.
 * @param signal - cancellation.
 * @returns the new grant, including its next refresh token.
 * @throws GithubAuthError `GITHUB_AUTH_REJECTED` when GitHub refuses the refresh token (expired or already used), so
 *   the user must sign in again; `GITHUB_AUTH_REQUEST_FAILED` and `GITHUB_AUTH_BAD_RESPONSE` when GitHub cannot be read.
 */
export async function refreshAccessToken(
  target: DeviceFlowTarget, refreshToken: string, environment: DeviceFlowEnvironment, signal?: AbortSignal,
): Promise<AccessGrant> {
  const json = await postForm(environment, webUrl(target.host, '/login/oauth/access_token'), {
    client_id: target.clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  }, signal)
  const parsed = tokenSchema.safeParse(json)
  if (!parsed.success) throw authError('GitHub answered an unexpected token response.', 'GITHUB_AUTH_BAD_RESPONSE')
  if ('error' in parsed.data) throw authError(`GitHub rejected the refresh token: ${parsed.data.error}.`, 'GITHUB_AUTH_REJECTED')
  return grantOf(parsed.data, environment.now())
}

/** The account a token belongs to. */
export interface GithubViewer {
  /** Current login; an account can be renamed. */
  readonly login: string
  /** Numeric account id, which never changes. */
  readonly id: number
}

/**
 * Read the account a token belongs to.
 * @param host - GitHub host name.
 * @param token - OAuth access token.
 * @param environment - network and clock.
 * @param signal - cancellation.
 * @returns the account login and id.
 * @throws GithubAuthError `GITHUB_AUTH_REJECTED` only for HTTP 401, which means the token is revoked or expired;
 *   `GITHUB_AUTH_REQUEST_FAILED` for rate limits, 403 (IP allow lists, abuse limits), and network failures, none of
 *   which prove the token invalid; `GITHUB_AUTH_ABORTED` on cancellation.
 */
export async function fetchViewer(
  host: string, token: string, environment: DeviceFlowEnvironment, signal?: AbortSignal,
): Promise<GithubViewer> {
  let response: Response
  try {
    response = await environment.fetch(apiUrl(host, '/user'), {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted === true) throw authError('GitHub sign-in check was cancelled.', 'GITHUB_AUTH_ABORTED', { cause: error })
    throw authError(`Could not reach ${host}.`, 'GITHUB_AUTH_REQUEST_FAILED', { cause: error })
  }
  if (response.status === 401) throw authError('GitHub no longer accepts the stored sign-in.', 'GITHUB_AUTH_REJECTED')
  if (!response.ok) throw authError(`GitHub answered HTTP ${response.status}.`, 'GITHUB_AUTH_REQUEST_FAILED')
  const parsed = viewerSchema.safeParse(await response.json().catch(() => undefined))
  if (!parsed.success) throw authError('GitHub answered an unexpected account response.', 'GITHUB_AUTH_BAD_RESPONSE')
  return parsed.data
}
