/**
 * The GitHub sign-in service: starts a device-flow login, keeps the resulting token as one credential record, and
 * reports or clears the stored sign-in.
 *
 * @module @deepseek-ai/dsh-session-sync-github/auth
 */

import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import z from 'zod'
import { fetchViewer, GithubAuthError, pollAccessToken, requestDeviceCode } from './device-flow.ts'
import { assertRepoPrivate, ensureRepo, repoError } from './repo.ts'
import type { SyncRepo } from './repo.ts'
import type { DeviceCode, DeviceFlowEnvironment, DeviceFlowTarget, GithubViewer } from './device-flow.ts'

/** Scope of the credential record: the plugin's registered name. */
export const PLUGIN_NAME = 'session-sync-github'

/** Id of the token record below the plugin scope. */
const TOKEN_RECORD_ID = 'github-token'

const storedSchema = z.object({
  token: z.string().min(1),
  login: z.string().min(1),
  userId: z.number(),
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
   * @throws GithubAuthError `GITHUB_AUTH_REQUEST_FAILED` when GitHub cannot be reached or limits the request, so an offline or
   *   rate-limited device keeps its sign-in. Only HTTP 401 removes it.
   */
  status(signal?: AbortSignal): Promise<GithubSignInStatus>
  /**
   * Read the stored token for the sync engine.
   * @returns the token, or `undefined` while signed out.
   */
  token(): Promise<string | undefined>
  /**
   * Find this account's private sync repository, or create and mark it. Idempotent: every device signed in to the
   * same account reaches the same repository, so nothing is configured or stored.
   * @param signal - cancels the requests.
   * @returns the repository.
   * @throws GithubRepoError `GITHUB_REPO_NOT_SIGNED_IN` while signed out, `GITHUB_REPO_PUBLIC` for a marked repository
   *   that is public, and `GITHUB_REPO_NAME_TAKEN` when every candidate name belongs to an unrelated repository.
   */
  ensureRepo(signal?: AbortSignal): Promise<SyncRepo>
  /**
   * Confirm a repository is still private; the sync engine calls this before every push.
   * @param repo - the repository from {@link ensureRepo}.
   * @param signal - cancels the request.
   * @throws GithubRepoError `GITHUB_REPO_PUBLIC` when it is no longer private, `GITHUB_REPO_MISMATCH` when its id or owner changed,
   *   or a request code when GitHub cannot confirm it.
   */
  assertRepoPrivate(repo: SyncRepo, signal?: AbortSignal): Promise<void>
  /** Remove the stored sign-in; a no-op while signed out. The token stays valid on GitHub until revoked there. */
  logout(): Promise<void>
}

/**
 * Create the service over a credential provider.
 * @param credentials - provider holding the token record.
 * @param target - GitHub host, client id, and scope.
 * @param environment - network and clock.
 * @param repoName - preferred name of the sync repository.
 * @returns the service.
 */
export function createGithubSignIn(
  credentials: CredentialProvider, target: DeviceFlowTarget, environment: DeviceFlowEnvironment, repoName: string,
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
    const granted = new Set(grant.scope.split(/[\s,]+/u))
    const missing = target.scope.split(/\s+/u).filter(scope => scope.length > 0 && !granted.has(scope))
    if (missing.length > 0) {
      throw new GithubAuthError(`GitHub granted fewer scopes than requested; missing ${missing.join(', ')}.`, 'GITHUB_AUTH_REJECTED')
    }
    const viewer = await fetchViewer(target.host, grant.accessToken, environment, signal)
    const stored: StoredSignIn = { token: grant.accessToken, login: viewer.login, userId: viewer.id, scope: grant.scope, host: target.host }
    await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: stored }))
    return accountOf(stored)
  }

  return {
    async beginLogin(signal) {
      const code = await requestDeviceCode(target, environment, signal)
      // One device code is polled once: a second call shares the first call's outcome.
      let pending: Promise<GithubAccount> | undefined
      return {
        userCode: code.userCode,
        verificationUri: code.verificationUri,
        expiresAt: code.expiresAt,
        complete: (completeSignal) => {
          pending ??= finish(code, completeSignal)
          return pending
        },
      }
    },
    async status(signal) {
      const stored = await readStored()
      if (stored === undefined) return { signedIn: false }
      let viewer: GithubViewer
      try {
        viewer = await fetchViewer(target.host, stored.token, environment, signal)
      } catch (error) {
        // Only HTTP 401 proves the token invalid. The record is deleted only while it still holds the token that was
        // checked, so a sign-in completed meanwhile survives.
        if (error instanceof GithubAuthError && error.code === 'GITHUB_AUTH_REJECTED') {
          if ((await readStored())?.token === stored.token) await credentials.deleteRecord(key)
          return { signedIn: false }
        }
        throw error
      }
      if (viewer.login === stored.login && viewer.id === stored.userId) {
        return { signedIn: true, account: accountOf(stored) }
      }
      // The account was renamed: keep the record current, unless a new sign-in replaced the checked token meanwhile.
      const renamed: StoredSignIn = { ...stored, login: viewer.login, userId: viewer.id }
      await credentials.modifyRecord(key, (current) => {
        const parsed = current?.kind === 'grant' ? storedSchema.safeParse(current.payload) : undefined
        return Promise.resolve(parsed?.success === true && parsed.data.token === stored.token
          ? { kind: 'grant', payload: renamed }
          : undefined)
      })
      return { signedIn: true, account: accountOf(renamed) }
    },
    async token() {
      return (await readStored())?.token
    },
    async ensureRepo(signal) {
      const stored = await readStored()
      if (stored === undefined) throw repoError('Sign in to GitHub before syncing sessions.', 'GITHUB_REPO_NOT_SIGNED_IN')
      // The stored login can be stale after a rename, and another account may now hold it, so read both fresh.
      const viewer = await fetchViewer(target.host, stored.token, environment, signal)
      return await ensureRepo({ host: target.host, token: stored.token, environment }, viewer, repoName, signal)
    },
    async assertRepoPrivate(repo, signal) {
      const stored = await readStored()
      if (stored === undefined) throw repoError('Sign in to GitHub before syncing sessions.', 'GITHUB_REPO_NOT_SIGNED_IN')
      await assertRepoPrivate({ host: target.host, token: stored.token, environment }, repo, stored.userId, signal)
    },
    async logout() {
      await credentials.deleteRecord(key)
    },
  }
}
