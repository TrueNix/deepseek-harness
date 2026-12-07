/**
 * Provides `ctx.sessionSyncGithub`: GitHub device-flow sign-in whose token the session-sync engine uses to reach a
 * private repository. The sign-in lives in `ctx.credentials`, never in configuration or in a synced file.
 *
 * @module @deepseek-ai/dsh-session-sync-github
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createGithubSignIn, PLUGIN_NAME } from './auth.ts'
import type { GithubSignIn } from './auth.ts'
import { productionEnvironment } from './environment.ts'
import { createGithubRemote } from './remote.ts'

export { GithubAuthError } from './device-flow.ts'
export type { GithubAuthErrorCode } from './device-flow.ts'
export { GithubRepoError, MARKER_PATH } from './repo.ts'
export type { GithubRepoErrorCode, SyncRepo } from './repo.ts'
export type { GithubAccount, GithubSignIn, GithubSignInStatus, LoginAttempt } from './auth.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** GitHub device-flow sign-in for session sync. */
    sessionSyncGithub: GithubSignIn
  }
}

/** Scope of the credential record: this plugin's registered name. */
export const name = PLUGIN_NAME
/** The credential seam holds the token record. */
export const inject = ['credentials']

/** GitHub host, OAuth app, and requested scopes. */
export interface Config {
  /** Client id of the GitHub OAuth app with the device flow enabled; required, not a secret. */
  clientId: string
  /** GitHub host: `github.com`, or a GitHub Enterprise Server host name. */
  host?: string
  /** Space-separated OAuth scopes; `repo` reads and writes the private sync repository. */
  scope?: string
  /** Preferred name of the private sync repository, created in the signed-in account on first use. */
  repoName?: string
}

const REPO_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,90}$/u

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i

export const Config: z<Config> = z.object({
  clientId: z.string().required().description('GitHub OAuth app client id (device flow enabled)'),
  host: z.string().pattern(HOST).default('github.com'),
  scope: z.string().default('repo'),
  repoName: z.string().pattern(REPO_NAME).default('deepseek-harness-sessions'),
})

/**
 * Provide `sessionSyncGithub` and the `sessionSyncRemote` store that writes to its repository.
 * @param ctx - context carrying `credentials`.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const { host, clientId, scope, repoName } = config as Required<Config>
  // Host names compare case-insensitively, but every URL and stored record uses the lowercase form.
  const signIn = createGithubSignIn(
    ctx.credentials, { host: host.toLowerCase(), clientId, scope }, productionEnvironment, repoName,
  )
  ctx.provide('sessionSyncGithub', signIn)
  ctx.provide('sessionSyncRemote', createGithubRemote({ host: host.toLowerCase(), environment: productionEnvironment, signIn }))
}
