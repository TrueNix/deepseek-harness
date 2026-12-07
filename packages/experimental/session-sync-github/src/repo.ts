/**
 * The private repository session sync writes to. {@link ensureRepo} finds or creates it from the signed-in account
 * alone, so a second device reaches the same repository without any configuration, and {@link assertRepoPrivate}
 * lets the sync engine refuse to push when the repository has become public.
 *
 * @module @deepseek-ai/dsh-session-sync-github/repo
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import z from 'zod'
import { apiUrl } from './device-flow.ts'
import type { DeviceFlowEnvironment } from './device-flow.ts'

/** Failure codes of {@link GithubRepoError}. */
export type GithubRepoErrorCode =
  | 'GITHUB_REPO_NOT_SIGNED_IN'
  | 'GITHUB_REPO_UNAUTHORIZED'
  | 'GITHUB_REPO_PUBLIC'
  | 'GITHUB_REPO_NAME_TAKEN'
  | 'GITHUB_REPO_MISMATCH'
  | 'GITHUB_REPO_REDIRECTED'
  | 'GITHUB_REPO_ABORTED'
  | 'GITHUB_REPO_REQUEST_FAILED'
  | 'GITHUB_REPO_BAD_RESPONSE'

/** A repository step that failed; route on `code`, which is stable, not on the message. */
export class GithubRepoError extends HarnessError {}

/**
 * Create a {@link GithubRepoError} whose code is one of {@link GithubRepoErrorCode}.
 * @param message - readable text.
 * @param code - stable failure class.
 * @param options - chained cause.
 * @returns the error.
 */
export function repoError(message: string, code: GithubRepoErrorCode, options?: ErrorOptions): GithubRepoError {
  return new GithubRepoError(message, code, options)
}

/** The sync repository of one account. */
export interface SyncRepo {
  /** Owner login. */
  readonly owner: string
  /** Repository name, which can carry a numeric suffix when the preferred name belongs to another repository. */
  readonly name: string
  /** GitHub's numeric repository id; later checks compare it, so a repository replaced under the same name is detected. */
  readonly id: number
  /** GitHub's numeric id of the owning account. */
  readonly ownerId: number
  /** Branch that holds the synced sessions. */
  readonly defaultBranch: string
  /** Browser address of the repository. */
  readonly url: string
  /** Whether this call created the repository. */
  readonly created: boolean
}

/** Path of the file that marks a repository as this application's sync repository. */
export const MARKER_PATH = '.dsh-session-sync.json'

/** Value of the marker's `app` field. */
const MARKER_APP = 'deepseek-harness-session-sync'

/** Description set on a repository this application creates; an unmarked repository is adopted only if it carries it. */
export const REPO_DESCRIPTION = 'DeepSeek Harness session sync. Created automatically; contains private session transcripts.'

/** Most repository names tried, the preferred name first, before giving up. */
const MAX_NAME_ATTEMPTS = 5

/** Times the marker write is attempted while GitHub finishes initializing a new repository. */
const MARKER_WRITE_ATTEMPTS = 3

/** Milliseconds between marker write attempts. */
const MARKER_WRITE_DELAY_MS = 1000

const repoSchema = z.object({
  id: z.number(),
  name: z.string().min(1),
  private: z.boolean(),
  visibility: z.string().optional(),
  fork: z.boolean(),
  description: z.string().nullable(),
  default_branch: z.string().min(1),
  html_url: z.string().min(1),
  owner: z.object({ login: z.string().min(1), id: z.number(), type: z.string() }),
})

/** A parsed repository response. */
type RepoView = z.infer<typeof repoSchema>

const rootListingSchema = z.array(z.object({ name: z.string() }))

const markerFileSchema = z.object({ encoding: z.literal('base64'), content: z.string() })

const markerSchema = z.object({ app: z.literal(MARKER_APP) })

/** What one GitHub API call is made as. */
export interface RepoAccess {
  /** GitHub host name. */
  readonly host: string
  /** OAuth access token. */
  readonly token: string
  /** Network and clock. */
  readonly environment: DeviceFlowEnvironment
}

/** A response status with its parsed body, `undefined` when the body is not JSON. */
export interface ApiResult {
  readonly status: number
  readonly body: unknown
}

/**
 * Send one GitHub REST API request.
 * @param access - host, token, and environment.
 * @param method - HTTP method.
 * @param path - absolute API path.
 * @param payload - JSON request body.
 * @param signal - cancellation.
 * @param accept - `Accept` header value.
 * @returns the response, which is never a redirect.
 * @throws GithubRepoError `GITHUB_REPO_UNAUTHORIZED` for HTTP 401, `GITHUB_REPO_REDIRECTED` for any 3xx, `GITHUB_REPO_ABORTED`
 *   on cancellation, and `GITHUB_REPO_REQUEST_FAILED` when GitHub is unreachable.
 */
async function send(
  access: RepoAccess, method: string, path: string, payload: unknown, signal: AbortSignal | undefined, accept: string,
): Promise<Response> {
  let response: Response
  try {
    response = await access.environment.fetch(apiUrl(access.host, path), {
      method,
      headers: {
        accept,
        authorization: `Bearer ${access.token}`,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      // A renamed or transferred repository answers with a redirect to another owner, who is never trusted implicitly.
      redirect: 'manual',
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (signal?.aborted === true) throw repoError('Repository setup was cancelled.', 'GITHUB_REPO_ABORTED', { cause: error })
    throw repoError(`Could not reach ${access.host}.`, 'GITHUB_REPO_REQUEST_FAILED', { cause: error })
  }
  if (response.status >= 300 && response.status < 400) {
    throw repoError(`GitHub redirected ${method} ${path}; the repository was renamed or transferred.`, 'GITHUB_REPO_REDIRECTED')
  }
  if (response.status === 401) {
    throw repoError('GitHub no longer accepts the stored sign-in.', 'GITHUB_REPO_UNAUTHORIZED')
  }
  return response
}

/**
 * Call the GitHub REST API and read a JSON answer.
 * @param access - host, token, and environment.
 * @param method - HTTP method.
 * @param path - absolute API path.
 * @param payload - JSON request body.
 * @param signal - cancellation.
 * @returns the status and parsed body.
 * @throws GithubRepoError as {@link send} does.
 */
export async function callApi(
  access: RepoAccess, method: string, path: string, payload?: unknown, signal?: AbortSignal,
): Promise<ApiResult> {
  const response = await send(access, method, path, payload, signal, 'application/vnd.github+json')
  return { status: response.status, body: await response.json().catch(() => undefined) }
}

/**
 * Read a file's raw bytes through the contents API.
 * @param access - host, token, and environment.
 * @param path - absolute API path of the contents entry.
 * @param signal - cancellation.
 * @returns the status and the response bytes.
 * @throws GithubRepoError as {@link send} does.
 */
export async function callRaw(
  access: RepoAccess, path: string, signal?: AbortSignal,
): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
  const response = await send(access, 'GET', path, undefined, signal, 'application/vnd.github.raw+json')
  return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) }
}

const call = callApi

/**
 * Parse a repository response.
 * @param result - the API result.
 * @returns the repository fields.
 * @throws GithubRepoError `GITHUB_REPO_BAD_RESPONSE` for unexpected fields.
 */
function parseRepo(result: ApiResult): RepoView {
  const parsed = repoSchema.safeParse(result.body)
  if (!parsed.success) throw repoError('GitHub answered an unexpected repository response.', 'GITHUB_REPO_BAD_RESPONSE')
  return parsed.data
}

/**
 * Tell whether a repository carries this application's marker file.
 * @param access - host, token, and environment.
 * @param owner - repository owner.
 * @param name - repository name.
 * @param signal - cancellation.
 * @returns true when the marker exists and names this application.
 * @throws GithubRepoError for any answer other than the marker or its absence.
 */
async function hasMarker(access: RepoAccess, owner: string, name: string, signal?: AbortSignal): Promise<boolean> {
  const result = await call(access, 'GET', `/repos/${owner}/${name}/contents/${MARKER_PATH}`, undefined, signal)
  // GitHub answers 404 for a missing file and 404 for an empty repository, and neither carries the marker.
  if (result.status === 404) return false
  if (result.status !== 200) throw repoError(`GitHub answered HTTP ${result.status} for the marker file.`, 'GITHUB_REPO_REQUEST_FAILED')
  const file = markerFileSchema.safeParse(result.body)
  if (!file.success) return false
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(file.data.content, 'base64').toString('utf8'))
  } catch (error) {
    void error // A marker that is not JSON belongs to someone else's file.
    return false
  }
  return markerSchema.safeParse(decoded).success
}

/**
 * Write the marker file into a repository GitHub has just created.
 * @param access - host, token, and environment.
 * @param owner - repository owner.
 * @param name - repository name.
 * @param signal - cancellation.
 * @throws GithubRepoError when every attempt fails.
 */
async function writeMarker(access: RepoAccess, owner: string, name: string, signal?: AbortSignal): Promise<void> {
  const content = Buffer.from(`${JSON.stringify({ app: MARKER_APP, version: 1 })}\n`).toString('base64')
  for (let attempt = 1; ; attempt += 1) {
    const result = await call(
      access, 'PUT', `/repos/${owner}/${name}/contents/${MARKER_PATH}`,
      { message: 'Mark as DeepSeek Harness session sync repository', content }, signal,
    )
    if (result.status === 200 || result.status === 201) return
    // A repository that GitHub is still initializing answers 404 or 409 for a short time.
    const retryable = result.status === 404 || result.status === 409
    if (!retryable || attempt >= MARKER_WRITE_ATTEMPTS) {
      throw repoError(`GitHub answered HTTP ${result.status} while marking the repository.`, 'GITHUB_REPO_REQUEST_FAILED')
    }
    try {
      await access.environment.sleep(MARKER_WRITE_DELAY_MS, signal)
    } catch (error) {
      throw repoError('Repository setup was cancelled.', 'GITHUB_REPO_ABORTED', { cause: error })
    }
  }
}

/**
 * Candidate names for the sync repository: the preferred name, then numeric suffixes.
 * @param preferred - preferred repository name.
 * @param attempt - zero-based attempt number.
 * @returns the name to try.
 */
function candidateName(preferred: string, attempt: number): string {
  return attempt === 0 ? preferred : `${preferred}-${attempt + 1}`
}

/** The signed-in account a repository must belong to. */
export interface RepoViewer {
  /** Current login, read fresh from GitHub because an account can be renamed. */
  readonly login: string
  /** Numeric account id, which never changes. */
  readonly id: number
}

/**
 * Tell whether a repository is private everywhere GitHub distinguishes: `private` is set and `visibility`, when
 * present, is `private` rather than `internal`, which every enterprise member can read.
 * @param repo - parsed repository.
 * @returns true for a repository only its owner and invited collaborators can read.
 */
function isPrivate(repo: RepoView): boolean {
  return repo.private && (repo.visibility === undefined || repo.visibility === 'private')
}

/**
 * Tell whether a repository is a non-fork repository of the viewer's personal account.
 * @param repo - parsed repository.
 * @param viewer - the signed-in account.
 * @returns true when sessions may be written there once it is marked.
 */
function isViewersOwn(repo: RepoView, viewer: RepoViewer): boolean {
  return repo.owner.id === viewer.id && repo.owner.type === 'User' && !repo.fork
}

/**
 * Tell whether an unmarked repository is the empty one this application created and never finished marking, for
 * example when the marker write failed or another device is still writing it.
 * @param access - host, token, and environment.
 * @param repo - parsed repository the viewer owns.
 * @param signal - cancellation.
 * @returns true for a private repository with this application's description and no content beyond the initial README.
 * @throws GithubRepoError when GitHub answers neither a listing nor an empty repository.
 */
async function isUnfinishedOwnRepo(access: RepoAccess, repo: RepoView, signal?: AbortSignal): Promise<boolean> {
  if (!isPrivate(repo) || repo.description !== REPO_DESCRIPTION) return false
  const listing = await call(access, 'GET', `/repos/${repo.owner.login}/${repo.name}/contents`, undefined, signal)
  if (listing.status === 404) return true
  if (listing.status !== 200) {
    throw repoError(`GitHub answered HTTP ${listing.status} for the repository contents.`, 'GITHUB_REPO_REQUEST_FAILED')
  }
  const files = rootListingSchema.safeParse(listing.body)
  return files.success && files.data.every(file => file.name === 'README.md')
}

/**
 * Find this application's private sync repository for an account, or create it.
 *
 * A repository is reused only when it is a non-fork repository of the viewer's personal account, is private
 * (not `internal`), and carries the marker file, so an unrelated repository that happens to share the name is never
 * written to. An unmarked repository is completed rather than skipped only when it is private, has this
 * application's description, and holds nothing but the initial README: that is a repository whose marker write was
 * interrupted. Any other repository sharing the name is skipped for a numeric suffix. A marked repository that has
 * become public is refused, because it holds session transcripts. Redirects are never followed.
 * @param access - host, token, and environment.
 * @param viewer - the signed-in account, read fresh from GitHub.
 * @param preferredName - preferred repository name.
 * @param signal - cancellation.
 * @returns the repository.
 * @throws GithubRepoError `GITHUB_REPO_PUBLIC` for a public marked repository, `GITHUB_REPO_NAME_TAKEN` when every
 *   candidate name belongs to an unrelated repository, `GITHUB_REPO_REDIRECTED` for a renamed or transferred one, and the
 *   request, authorization, and response codes.
 */
export async function ensureRepo(
  access: RepoAccess, viewer: RepoViewer, preferredName: string, signal?: AbortSignal,
): Promise<SyncRepo> {
  for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
    const name = candidateName(preferredName, attempt)
    let existing = await call(access, 'GET', `/repos/${viewer.login}/${name}`, undefined, signal)
    if (existing.status === 404) {
      const created = await createRepo(access, viewer, name, signal)
      if (created !== undefined) return created
      // GitHub refused the name with HTTP 422. A repository created between the lookup and the creation shows up now.
      existing = await call(access, 'GET', `/repos/${viewer.login}/${name}`, undefined, signal)
      if (existing.status === 404) {
        throw repoError(`GitHub refused to create ${viewer.login}/${name}.`, 'GITHUB_REPO_REQUEST_FAILED')
      }
    }
    if (existing.status !== 200) {
      throw repoError(`GitHub answered HTTP ${existing.status} for ${viewer.login}/${name}.`, 'GITHUB_REPO_REQUEST_FAILED')
    }
    const repo = parseRepo(existing)
    if (!isViewersOwn(repo, viewer)) continue
    if (await hasMarker(access, repo.owner.login, repo.name, signal)) {
      if (!isPrivate(repo)) {
        throw repoError(`${repo.owner.login}/${repo.name} is not private; session sync will not use it.`, 'GITHUB_REPO_PUBLIC')
      }
      return summarize(repo, false)
    }
    if (await isUnfinishedOwnRepo(access, repo, signal)) {
      await writeMarker(access, repo.owner.login, repo.name, signal)
      return summarize(repo, false)
    }
  }
  const last = candidateName(preferredName, MAX_NAME_ATTEMPTS - 1)
  throw repoError(`Every repository name from ${preferredName} to ${last} belongs to another repository.`, 'GITHUB_REPO_NAME_TAKEN')
}

/**
 * Create the private repository and mark it.
 * @param access - host, token, and environment.
 * @param viewer - the signed-in account.
 * @param name - repository name.
 * @param signal - cancellation.
 * @returns the new repository, or `undefined` when the name is already taken (HTTP 422).
 * @throws GithubRepoError for any other failure, including a response that is not a private repository of the viewer.
 */
async function createRepo(
  access: RepoAccess, viewer: RepoViewer, name: string, signal?: AbortSignal,
): Promise<SyncRepo | undefined> {
  const result = await call(access, 'POST', '/user/repos', {
    name, private: true, auto_init: true, description: REPO_DESCRIPTION,
  }, signal)
  if (result.status === 422) return undefined
  if (result.status !== 201) {
    const reason = result.status === 403 ? 'HTTP 403: the token lacks permission or a rate limit applies' : `HTTP ${result.status}`
    throw repoError(`GitHub did not create the sync repository: ${reason}.`, 'GITHUB_REPO_REQUEST_FAILED')
  }
  const repo = parseRepo(result)
  if (!isPrivate(repo) || !isViewersOwn(repo, viewer)) {
    throw repoError(`${repo.owner.login}/${repo.name} was not created as a private repository of the signed-in account.`, 'GITHUB_REPO_MISMATCH')
  }
  await writeMarker(access, repo.owner.login, repo.name, signal)
  return summarize(repo, true)
}

/**
 * Reduce a repository response to the fields the sync engine uses.
 * @param repo - parsed repository.
 * @param created - whether this call created it.
 * @returns the summary.
 */
function summarize(repo: RepoView, created: boolean): SyncRepo {
  return {
    owner: repo.owner.login, name: repo.name, id: repo.id, ownerId: repo.owner.id,
    defaultBranch: repo.default_branch, url: repo.html_url, created,
  }
}

/**
 * Confirm the repository is still the same private repository of the same account, to run before every push.
 * The lookup is by numeric id, so a repository that was renamed, transferred, or deleted and recreated under the same
 * name is detected.
 * @param access - host, token, and environment.
 * @param repo - the sync repository from {@link ensureRepo}.
 * @param ownerId - id of the currently signed-in account, which must still own the repository.
 * @param signal - cancellation.
 * @throws GithubRepoError `GITHUB_REPO_PUBLIC` when the repository is no longer private, `GITHUB_REPO_MISMATCH` when
 *   its id, owner, or fork status changed, and the request and response codes when GitHub cannot confirm it. An
 *   unconfirmed repository is treated as not safe to push to. The check cannot close the interval between itself and
 *   the push.
 */
export async function assertRepoPrivate(
  access: RepoAccess, repo: SyncRepo, ownerId: number, signal?: AbortSignal,
): Promise<void> {
  const result = await call(access, 'GET', `/repositories/${repo.id}`, undefined, signal)
  if (result.status !== 200) {
    throw repoError(`GitHub answered HTTP ${result.status} for ${repo.owner}/${repo.name}.`, 'GITHUB_REPO_REQUEST_FAILED')
  }
  const current = parseRepo(result)
  if (current.id !== repo.id || current.owner.id !== ownerId || current.owner.id !== repo.ownerId
    || current.owner.type !== 'User' || current.fork) {
    throw repoError(`${repo.owner}/${repo.name} is no longer the sync repository of the signed-in account.`, 'GITHUB_REPO_MISMATCH')
  }
  if (!isPrivate(current)) {
    throw repoError(`${repo.owner}/${repo.name} is not private; session sync will not push to it.`, 'GITHUB_REPO_PUBLIC')
  }
}
