import { SyncRemoteConflictError } from '@deepseek-ai/dsh-session-sync'
import { describe, expect, it } from 'vitest'
import { createGithubRemote } from '../src/remote.ts'
import type { GithubRemoteDeps } from '../src/remote.ts'
import { GithubRepoError } from '../src/repo.ts'
import type { SyncRepo } from '../src/repo.ts'

/** The address of a fetch input. */
function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

const repo: SyncRepo = {
  owner: 'octo', name: 'sessions', id: 7, ownerId: 1, defaultBranch: 'main', url: 'https://github.com/octo/sessions', created: false,
}

/** Scripted answer for the calls whose `METHOD path` contains `match`; the first matching entry is used. */
type Answer = { status: number; body?: unknown; raw?: string } | Error

function setup(answers: Array<[string, Answer]> = [], token: string | null = 'tok') {
  const calls: Array<{ call: string; body: unknown; headers: HeadersInit | undefined }> = []
  const asserted: SyncRepo[] = []
  let lookups = 0
  let lookupFailure: Error | undefined
  const deps: GithubRemoteDeps = {
    host: 'github.com',
    environment: {
      now: () => 0,
      sleep: () => Promise.resolve(),
      fetch: (input, init) => {
        const url = urlOf(input)
        const call = `${init?.method ?? 'GET'} ${url.replace('https://api.github.com', '')}`
        calls.push({ call, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, headers: init?.headers })
        const entry = answers.find(([match]) => call.includes(match))
        const answer = entry?.[1]
        if (answer instanceof Error) return Promise.reject(answer)
        if (answer === undefined) return Promise.resolve(new Response('{}', { status: 404 }))
        return Promise.resolve(new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), { status: answer.status }))
      },
    },
    signIn: {
      token: () => Promise.resolve(token ?? undefined),
      ensureRepo: () => {
        lookups += 1
        return lookupFailure === undefined ? Promise.resolve(repo) : Promise.reject(lookupFailure)
      },
      assertRepoPrivate: (checked) => { asserted.push(checked); return Promise.resolve() },
    },
  }
  return {
    remote: createGithubRemote(deps), calls, asserted, lookups: () => lookups,
    failLookup: (error: Error | undefined) => { lookupFailure = error },
  }
}

const commitAnswers = (patch: Answer): Array<[string, Answer]> => [
  ['GET /repos/octo/sessions/git/ref/heads/main', { status: 200, body: { object: { sha: 'head1' } } }],
  ['GET /repos/octo/sessions/git/commits/head1', { status: 200, body: { tree: { sha: 'tree0' } } }],
  ['POST /repos/octo/sessions/git/blobs', { status: 201, body: { sha: 'blob1' } }],
  ['POST /repos/octo/sessions/git/trees', { status: 201, body: { sha: 'tree1' } }],
  ['POST /repos/octo/sessions/git/commits', { status: 201, body: { sha: 'commit1' } }],
  ['PATCH /repos/octo/sessions/git/refs/heads/main', patch],
]

describe('listChildren', () => {
  it('lists the entries of a directory through the trees API', async () => {
    const f = setup([['git/trees/main:sessions/a%20b', { status: 200, body: { tree: [{ path: 'x' }, { path: 'y' }], truncated: false } }]])
    expect(await f.remote.listChildren('sessions/a b')).toEqual(['x', 'y'])
  })

  it('lists nothing for a missing directory or an empty repository', async () => {
    const missing = setup()
    expect(await missing.remote.listChildren('sessions')).toEqual([])
    const empty = setup([['git/trees', { status: 409 }]])
    expect(await empty.remote.listChildren('sessions')).toEqual([])
  })

  it('refuses a truncated or malformed listing', async () => {
    const truncated = setup([['git/trees', { status: 200, body: { tree: [], truncated: true } }]])
    await expect(truncated.remote.listChildren('sessions')).rejects.toMatchObject({ code: 'GITHUB_REPO_BAD_RESPONSE' })
    const broken = setup([['git/trees', { status: 500 }]])
    await expect(broken.remote.listChildren('sessions')).rejects.toBeInstanceOf(GithubRepoError)
  })

  it('requires a stored sign-in', async () => {
    const f = setup([], null)
    await expect(f.remote.listChildren('sessions')).rejects.toMatchObject({ code: 'GITHUB_REPO_NOT_SIGNED_IN' })
  })
})

describe('read', () => {
  it('returns the raw bytes of a file on the default branch', async () => {
    const f = setup([['contents/sessions/a/manifest.json', { status: 200, raw: 'hello' }]])
    const bytes = await f.remote.read('sessions/a/manifest.json')
    expect(new TextDecoder().decode(bytes)).toBe('hello')
    expect(f.calls[0]?.call).toContain('?ref=main')
  })

  it('returns undefined for a missing file and fails on other statuses', async () => {
    expect(await setup().remote.read('sessions/a')).toBeUndefined()
    const failing = setup([['contents', { status: 500 }]])
    await expect(failing.remote.read('sessions/a')).rejects.toMatchObject({ code: 'GITHUB_REPO_BAD_RESPONSE' })
  })
})

describe('commit', () => {
  it('stores every file in one fast-forward commit after confirming the repository is private', async () => {
    const f = setup(commitAnswers({ status: 200, body: { object: { sha: 'commit1' } } }))
    await f.remote.commit([
      { path: 'sessions/a/seg.zst', content: new Uint8Array([1, 2]) },
      { path: 'sessions/a/manifest.json', content: new Uint8Array([3]) },
    ], 'sync')
    expect(f.asserted).toEqual([repo])
    const blobs = f.calls.filter(entry => entry.call.startsWith('POST /repos/octo/sessions/git/blobs'))
    expect(blobs.map(entry => entry.body)).toEqual([
      { content: 'AQI=', encoding: 'base64' }, { content: 'Aw==', encoding: 'base64' },
    ])
    expect(f.calls.find(entry => entry.call.includes('git/trees'))?.body).toEqual({
      base_tree: 'tree0',
      tree: [
        { path: 'sessions/a/seg.zst', mode: '100644', type: 'blob', sha: 'blob1' },
        { path: 'sessions/a/manifest.json', mode: '100644', type: 'blob', sha: 'blob1' },
      ],
    })
    expect(f.calls.find(entry => entry.call.startsWith('POST /repos/octo/sessions/git/commits'))?.body)
      .toEqual({ message: 'sync', tree: 'tree1', parents: ['head1'] })
    expect(f.calls.at(-1)?.body).toEqual({ sha: 'commit1', force: false })
  })

  it('reports a branch that moved as a conflict', async () => {
    const f = setup(commitAnswers({ status: 422, body: { message: 'Update is not a fast forward' } }))
    await expect(f.remote.commit([{ path: 'a', content: new Uint8Array() }], 'sync')).rejects.toBeInstanceOf(SyncRemoteConflictError)
  })

  it('fails when a step answers with something unusable', async () => {
    const f = setup(commitAnswers({ status: 500 }))
    await expect(f.remote.commit([{ path: 'a', content: new Uint8Array() }], 'sync')).rejects.toMatchObject({ code: 'GITHUB_REPO_BAD_RESPONSE' })
  })
})

describe('repository lookup', () => {
  it('shares one lookup and retries after a failure', async () => {
    const f = setup()
    f.failLookup(new Error('offline'))
    await expect(f.remote.read('a')).rejects.toThrow('offline')
    f.failLookup(undefined)
    await f.remote.read('a')
    await f.remote.read('b')
    expect(f.lookups()).toBe(2)
  })
})
