/**
 * The GitHub remote store: reads and writes the private sync repository through the Git Data API, so one commit holds
 * many files and the branch only moves forward.
 *
 * @module @deepseek-ai/dsh-session-sync-github/remote
 */

import type { RemoteFile, SyncRemote } from '@deepseek-ai/dsh-session-sync'
import { SyncRemoteConflictError } from '@deepseek-ai/dsh-session-sync'
import z from 'zod'
import type { GithubSignIn } from './auth.ts'
import type { DeviceFlowEnvironment } from './device-flow.ts'
import { callApi, callRaw, repoError } from './repo.ts'
import type { ApiResult, RepoAccess, SyncRepo } from './repo.ts'

const refSchema = z.object({ object: z.object({ sha: z.string().min(1) }) })

const commitSchema = z.object({ tree: z.object({ sha: z.string().min(1) }) })

const shaSchema = z.object({ sha: z.string().min(1) })

const treeSchema = z.object({ tree: z.array(z.object({ path: z.string() })), truncated: z.boolean() })

/** What {@link createGithubRemote} reads from its surroundings. */
export interface GithubRemoteDeps {
  /** GitHub host name. */
  readonly host: string
  /** Network and clock. */
  readonly environment: DeviceFlowEnvironment
  /** The sign-in that supplies the token and the repository. */
  readonly signIn: Pick<GithubSignIn, 'token' | 'ensureRepo' | 'assertRepoPrivate'>
}

/**
 * Encode a repository-relative path for a URL, keeping `/` separators.
 * @param path - path using `/`.
 * @returns the encoded path.
 */
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

/**
 * Parse a successful response body.
 * @param result - response with a status and body.
 * @param schema - expected fields.
 * @param what - description used in the failure text.
 * @returns the parsed body.
 * @throws GithubRepoError `GITHUB_REPO_BAD_RESPONSE` when the status is not a success or the body does not match.
 */
function parseBody<S extends z.ZodType>(result: ApiResult, schema: S, what: string): z.infer<S> {
  const parsed = result.status >= 200 && result.status < 300 ? schema.safeParse(result.body) : undefined
  if (parsed?.success !== true) {
    throw repoError(`GitHub answered HTTP ${result.status} for ${what}.`, 'GITHUB_REPO_BAD_RESPONSE')
  }
  return parsed.data
}

/**
 * Create the remote store over the signed-in account's sync repository. The repository is found or created on first
 * use and checked to be private before every commit.
 * @param deps - host, network, and sign-in.
 * @returns the store.
 */
export function createGithubRemote(deps: GithubRemoteDeps): SyncRemote {
  let repoLookup: Promise<SyncRepo> | undefined

  function repository(signal?: AbortSignal): Promise<SyncRepo> {
    repoLookup ??= deps.signIn.ensureRepo(signal)
    // A failed lookup is not remembered, so the next pass retries it.
    repoLookup.catch(() => { repoLookup = undefined })
    return repoLookup
  }

  async function access(): Promise<RepoAccess> {
    const token = await deps.signIn.token()
    if (token === undefined) throw repoError('Sign in to GitHub before syncing sessions.', 'GITHUB_REPO_NOT_SIGNED_IN')
    return { host: deps.host, token, environment: deps.environment }
  }

  return {
    async listChildren(directory, signal) {
      const [repo, auth] = [await repository(signal), await access()]
      const tree = `${encodeURIComponent(repo.defaultBranch)}:${encodePath(directory)}`
      const result = await callApi(auth, 'GET', `/repos/${repo.owner}/${repo.name}/git/trees/${tree}`, undefined, signal)
      // 404: no such directory. 409: the repository has no commit yet.
      if (result.status === 404 || result.status === 409) return []
      const listing = parseBody(result, treeSchema, `the listing of ${directory}`)
      if (listing.truncated) {
        throw repoError(`GitHub truncated the listing of ${directory}.`, 'GITHUB_REPO_BAD_RESPONSE')
      }
      return listing.tree.map(entry => entry.path)
    },
    async read(path, signal) {
      const [repo, auth] = [await repository(signal), await access()]
      const query = `ref=${encodeURIComponent(repo.defaultBranch)}`
      const result = await callRaw(auth, `/repos/${repo.owner}/${repo.name}/contents/${encodePath(path)}?${query}`, signal)
      if (result.status === 404) return undefined
      if (result.status !== 200) {
        throw repoError(`GitHub answered HTTP ${result.status} for ${path}.`, 'GITHUB_REPO_BAD_RESPONSE')
      }
      return result.bytes
    },
    async commit(files: readonly RemoteFile[], message, signal) {
      const repo = await repository(signal)
      await deps.signIn.assertRepoPrivate(repo, signal)
      const auth = await access()
      const base = `/repos/${repo.owner}/${repo.name}/git`
      const head = parseBody(
        await callApi(auth, 'GET', `${base}/ref/heads/${encodePath(repo.defaultBranch)}`, undefined, signal),
        refSchema, 'the branch head',
      ).object.sha
      const baseTree = parseBody(await callApi(auth, 'GET', `${base}/commits/${head}`, undefined, signal), commitSchema, 'the head commit').tree.sha
      const entries: { path: string; mode: '100644'; type: 'blob'; sha: string }[] = []
      for (const file of files) {
        const blob = await callApi(auth, 'POST', `${base}/blobs`, {
          content: Buffer.from(file.content).toString('base64'), encoding: 'base64',
        }, signal)
        entries.push({ path: file.path, mode: '100644', type: 'blob', sha: parseBody(blob, shaSchema, `the upload of ${file.path}`).sha })
      }
      const tree = parseBody(
        await callApi(auth, 'POST', `${base}/trees`, { base_tree: baseTree, tree: entries }, signal), shaSchema, 'the new tree',
      ).sha
      const created = parseBody(
        await callApi(auth, 'POST', `${base}/commits`, { message, tree, parents: [head] }, signal), shaSchema, 'the new commit',
      ).sha
      const moved = await callApi(
        auth, 'PATCH', `${base}/refs/heads/${encodePath(repo.defaultBranch)}`, { sha: created, force: false }, signal,
      )
      // 422: the update is not a fast-forward, so another device committed first.
      if (moved.status === 422) throw new SyncRemoteConflictError(`${repo.owner}/${repo.name} changed during the commit.`)
      parseBody(moved, refSchema, 'the branch update')
    },
  }
}
