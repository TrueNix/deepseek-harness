/**
 * The GitHub sign-in service: starts a device-flow login, keeps the resulting token as one credential record, and
 * reports or clears the stored sign-in.
 *
 * @module @deepseek-ai/dsh-session-sync-github/auth
 */

import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import z from 'zod'
import { fetchViewerLogin, GithubAuthError, pollAccessToken, requestDeviceCode } from './device-flow.ts'
import type { DeviceCode, DeviceFlowEnvironment, DeviceFlowTarget } from './device-flow.ts'

/** Scope of the credential record: the plugin's registered name. */
export const PLUGIN_NAME = 'session-sync-github'

/** Id of the token record below the plugin scope. */
const TOKEN_RECORD_ID = 'github-token'

const storedSchema = z.object({
  token: z.string().min(1),
  login: z.string().min(1),
  scope: z.string(),
  host: z.string().min(1),
})

/** What the credential record holds. */
type StoredSignIn = z.infer<typeof storedSchema>

/** The signed-in account, never including the token. */
export interface GithubAccount {
  /** Account login. */
  readonly login: string
  /** Scopes GitHub granted. */
  readonly scope: string
  /** GitHub host the sign-in belongs to. */
  readonly host: string
}

/** The result of {@link GithubSignIn.status}. */
export type GithubSignInStatus =
  | { readonly signedIn: false }
  | { readonly signedIn: true; readonly account: GithubAccount }

/** One login in progress. */
export interface LoginAttempt {
  /** Code the user types at {@link verificationUri}. */
  readonly userCode: string
  /** Address where the user enters the code. */
  readonly verificationUri: string
  /** Epoch milliseconds after which the code is rejected. */
  readonly expiresAt: number
  /**
   * Wait for the user to approve, then store the token.
   * @param signal - cancels the wait.
   * @returns the signed-in account.
   * @throws GithubAuthError when the code expires, the user declines, or the wait is cancelled.
   */
  complete(signal?: AbortSignal): Promise<GithubAccount>
}

/** The `sessionSyncGithub` service. */
export interface GithubSignIn {
  /**
   * Request a device code and return the login attempt for it. Starting a new attempt does not affect a stored
   * sign-in until {@link LoginAttempt.complete} succeeds.
   * @param signal - cancels the request.
   * @returns the attempt, carrying the code to show.
   * @throws GithubAuthError when GitHub is unreachable or refuses the client id.
   */
  beginLogin(signal?: AbortSignal): Promise<LoginAttempt>
  /**
   * Report the stored sign-in and confirm GitHub still accepts it.
   * @param signal - cancels the check.
   * @returns the account while the token is valid, otherwise `{ signedIn: false }`. A revoked token is removed.
   * @throws GithubAuthError `GITHUB_AUTH_REQUEST_FAILED` when GitHub cannot be reached, so an offline device keeps its sign-in.
   */
  status(signal?: AbortSignal): Promise<GithubSignInStatus>
  /**
   * Read the stored token for the sync engine.
   * @returns the token, or `undefined` while signed out.
   */
  token(): Promise<string | undefined>
  /** Remove the stored sign-in; a no-op while signed out. The token stays valid on GitHub until revoked there. */
  logout(): Promise<void>
}

/**
 * Create the service over a credential provider.
 * @param credentials - provider holding the token record.
 * @param target - GitHub host, client id, and scope.
 * @param environment - network and clock.
 * @returns the service.
 */
export function createGithubSignIn(
  credentials: CredentialProvider, target: DeviceFlowTarget, environment: DeviceFlowEnvironment,
): GithubSignIn {
  const key = credentialKey(PLUGIN_NAME, TOKEN_RECORD_ID)

  async function readStored(): Promise<StoredSignIn | undefined> {
    const record = await credentials.readRecord(key)
    if (record === undefined || record.kind !== 'grant') return undefined
    const parsed = storedSchema.safeParse(record.payload)
    return parsed.success && parsed.data.host === target.host ? parsed.data : undefined
  }

  function accountOf(stored: StoredSignIn): GithubAccount {
    return { login: stored.login, scope: stored.scope, host: stored.host }
  }

  async function finish(code: DeviceCode, signal?: AbortSignal): Promise<GithubAccount> {
    const grant = await pollAccessToken(target, code, environment, signal)
    const login = await fetchViewerLogin(target.host, grant.accessToken, environment, signal)
    const stored: StoredSignIn = { token: grant.accessToken, login, scope: grant.scope, host: target.host }
    await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: stored }))
    return accountOf(stored)
  }

  return {
    async beginLogin(signal) {
      const code = await requestDeviceCode(target, environment, signal)
      return {
        userCode: code.userCode,
        verificationUri: code.verificationUri,
        expiresAt: code.expiresAt,
        complete: completeSignal => finish(code, completeSignal),
      }
    },
    async status(signal) {
      const stored = await readStored()
      if (stored === undefined) return { signedIn: false }
      try {
        await fetchViewerLogin(target.host, stored.token, environment, signal)
      } catch (error) {
        if (error instanceof GithubAuthError && error.code === 'GITHUB_AUTH_REJECTED') {
          await credentials.deleteRecord(key)
          return { signedIn: false }
        }
        throw error
      }
      return { signedIn: true, account: accountOf(stored) }
    },
    async token() {
      return (await readStored())?.token
    },
    async logout() {
      await credentials.deleteRecord(key)
    },
  }
}
