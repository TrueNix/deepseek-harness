import { describe, expect, it } from 'vitest'
import { assertRepoPrivate, ensureRepo, GithubRepoError, MARKER_PATH, REPO_DESCRIPTION } from '../src/repo.ts'
import type { RepoAccess, RepoViewer, SyncRepo } from '../src/repo.ts'

/** The address of a fetch input. */
function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

/** One repository in the fake GitHub; every field not given is that of an ordinary repository of the viewer. */
interface FakeRepo {
  id: number
  private?: boolean
  visibility?: string
  fork?: boolean
  ownerId?: number
  ownerType?: string
  description?: string | null
  /** Raw marker file content (base64 text), or `undefined` for a repository without the file. */
  marker?: string
  /** Root directory entries; an empty repository answers 404 instead. */
  files?: string[] | 'empty' | 'invalid'
}

const viewer: RepoViewer = { login: 'octo', id: 1 }
const ownMarker = Buffer.from('{"app":"deepseek-harness-session-sync","version":1}\n').toString('base64')
const textOf = (value: string): string => Buffer.from(value).toString('base64')
const bodyOf = (init: RequestInit | undefined): string => typeof init?.body === 'string' ? init.body : ''

/** The status and body one scripted call answers instead of the fake's own logic. */
type Override = { status: number; body?: unknown } | Error

/** In-memory GitHub: repositories of one account plus per-call overrides. */
function fakeGithub(initial: Record<string, FakeRepo> = {}) {
  const repos = new Map(Object.entries(initial))
  const calls: string[] = []
  const inits: Array<RequestInit | undefined> = []
  const sleeps: number[] = []
  const overrides: Array<{ match: (call: string) => boolean; answer: Override }> = []
  let nextId = 100
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })
  const view = (name: string, repo: FakeRepo) => ({
    id: repo.id, name, private: repo.private ?? true, ...(repo.visibility === undefined ? {} : { visibility: repo.visibility }),
    fork: repo.fork ?? false, description: repo.description === undefined ? null : repo.description,
    default_branch: 'main', html_url: `https://github.com/octo/${name}`,
    owner: { login: 'octo', id: repo.ownerId ?? 1, type: repo.ownerType ?? 'User' },
  })
  const access: RepoAccess = {
    host: 'github.com',
    token: 'tok',
    environment: {
      now: () => 0,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve() },
      fetch: (input, init) => {
        const url = urlOf(input)
        const method = init?.method ?? 'GET'
        const path = url.replace('https://api.github.com', '')
        const call = `${method} ${path}`
        calls.push(call)
        inits.push(init)
        const entry = overrides.find(candidate => candidate.match(call))
        if (entry !== undefined) {
          overrides.splice(overrides.indexOf(entry), 1)
          if (entry.answer instanceof Error) return Promise.reject(entry.answer)
          return Promise.resolve(json(entry.answer.body ?? {}, entry.answer.status))
        }
        const repoMatch = /^\/repos\/octo\/([^/]+)$/u.exec(path)
        const fileMatch = /^\/repos\/octo\/([^/]+)\/contents\/(.+)$/u.exec(path)
        const rootMatch = /^\/repos\/octo\/([^/]+)\/contents$/u.exec(path)
        const idMatch = /^\/repositories\/(\d+)$/u.exec(path)
        if (method === 'GET' && fileMatch !== null) {
          const repo = repos.get(fileMatch[1] as string)
          return Promise.resolve(repo?.marker === undefined
            ? json({ message: 'Not Found' }, 404)
            : json({ encoding: 'base64', content: repo.marker }))
        }
        if (method === 'GET' && rootMatch !== null) {
          const files = repos.get(rootMatch[1] as string)?.files ?? ['README.md']
          if (files === 'empty') return Promise.resolve(json({ message: 'This repository is empty.' }, 404))
          return Promise.resolve(json(files === 'invalid' ? { not: 'an array' } : files.map(name => ({ name }))))
        }
        if (method === 'PUT' && fileMatch !== null) {
          const repo = repos.get(fileMatch[1] as string) as FakeRepo
          repo.marker = (JSON.parse(bodyOf(init)) as { content: string }).content
          return Promise.resolve(json({}, 201))
        }
        if (method === 'GET' && idMatch !== null) {
          const found = [...repos.entries()].find(([, repo]) => repo.id === Number(idMatch[1]))
          return Promise.resolve(found === undefined ? json({ message: 'Not Found' }, 404) : json(view(found[0], found[1])))
        }
        if (method === 'GET' && repoMatch !== null) {
          const name = repoMatch[1] as string
          const repo = repos.get(name)
          return Promise.resolve(repo === undefined ? json({ message: 'Not Found' }, 404) : json(view(name, repo)))
        }
        if (method === 'POST' && path === '/user/repos') {
          const body = JSON.parse(bodyOf(init)) as { name: string; private: boolean; description: string }
          if (repos.has(body.name)) return Promise.resolve(json({ message: 'exists' }, 422))
          const repo: FakeRepo = { id: nextId += 1, private: body.private, description: body.description }
          repos.set(body.name, repo)
          return Promise.resolve(json(view(body.name, repo), 201))
        }
        return Promise.reject(new Error(`unhandled ${call}`))
      },
    },
  }
  return {
    access, repos, calls, inits, sleeps,
    override: (match: string | RegExp, answer: Override) => overrides.push({
      match: call => typeof match === 'string' ? call === match : match.test(call), answer,
    }),
  }
}

type Github = ReturnType<typeof fakeGithub>

async function failure(promise: Promise<unknown>): Promise<GithubRepoError> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(GithubRepoError)
  return error as GithubRepoError
}

const find = (github: Github, name = 'sessions') => ensureRepo(github.access, viewer, name)
const marked = (extra: Partial<FakeRepo> = {}): FakeRepo => ({ id: 7, marker: ownMarker, ...extra })

describe('ensureRepo', () => {
  it('creates a private, initialized repository with this application\'s description and marks it', async () => {
    const github = fakeGithub()
    const repo = await find(github)
    expect(repo).toEqual({
      owner: 'octo', name: 'sessions', id: 101, ownerId: 1, defaultBranch: 'main', url: 'https://github.com/octo/sessions', created: true,
    })
    expect(github.repos.get('sessions')).toMatchObject({ private: true, marker: ownMarker, description: REPO_DESCRIPTION })
    expect(github.calls).toEqual([
      'GET /repos/octo/sessions', 'POST /user/repos', `PUT /repos/octo/sessions/contents/${MARKER_PATH}`,
    ])
    expect(JSON.parse(bodyOf(github.inits[1]))).toMatchObject({ name: 'sessions', private: true, auto_init: true })
  })

  it('reuses a private repository that carries the marker, so a second device finds it', async () => {
    const github = fakeGithub({ sessions: marked() })
    expect(await find(github)).toMatchObject({ id: 7, name: 'sessions', created: false })
    expect(github.calls.some(call => call.startsWith('POST'))).toBe(false)
  })

  it('never follows a redirect, because a transferred repository belongs to someone else', async () => {
    const github = fakeGithub({ sessions: marked() })
    await find(github)
    expect(github.inits.every(init => init?.redirect === 'manual')).toBe(true)
    const moved = fakeGithub()
    moved.override('GET /repos/octo/sessions', { status: 301 })
    expect((await failure(find(moved))).code).toBe('GITHUB_REPO_REDIRECTED')
  })

  it('never writes to a repository without the marker and takes the next free name', async () => {
    const github = fakeGithub({ sessions: { id: 7, description: 'my notes' } })
    expect(await find(github)).toMatchObject({ name: 'sessions-2', created: true })
    expect(github.repos.get('sessions')?.marker).toBeUndefined()
  })

  it('skips repositories whose marker file is not this application\'s', async () => {
    const github = fakeGithub({
      sessions: { id: 1, marker: textOf('{"app":"other"}') },
      'sessions-2': { id: 2, marker: textOf('not json') },
      'sessions-3': marked(),
    })
    github.override('GET /repos/octo/sessions/contents/.dsh-session-sync.json', { status: 200, body: { encoding: 'utf-8', content: 'x' } })
    expect(await find(github)).toMatchObject({ name: 'sessions-3', created: false })
  })

  it('skips a repository of another account, a fork, and an organization repository', async () => {
    const github = fakeGithub({
      sessions: marked({ ownerId: 2 }),
      'sessions-2': marked({ fork: true }),
      'sessions-3': marked({ ownerType: 'Organization' }),
    })
    expect(await find(github)).toMatchObject({ name: 'sessions-4', created: true })
  })

  it('refuses a marked repository that has become public or internal', async () => {
    expect((await failure(find(fakeGithub({ sessions: marked({ private: false }) })))).code).toBe('GITHUB_REPO_PUBLIC')
    expect((await failure(find(fakeGithub({ sessions: marked({ visibility: 'internal' }) })))).code).toBe('GITHUB_REPO_PUBLIC')
  })

  it('stops after five names that all belong to other repositories', async () => {
    const taken: Record<string, FakeRepo> = {}
    for (const name of ['sessions', 'sessions-2', 'sessions-3', 'sessions-4', 'sessions-5']) taken[name] = { id: 1 }
    const error = await failure(find(fakeGithub(taken)))
    expect(error.code).toBe('GITHUB_REPO_NAME_TAKEN')
    expect(error.message).toContain('sessions-5')
  })

  it('looks again when the name is taken between lookup and creation', async () => {
    const github = fakeGithub()
    github.override('POST /user/repos', { status: 422 })
    github.repos.set('sessions', marked({ id: 9 }))
    github.override('GET /repos/octo/sessions', { status: 404 })
    expect(await find(github)).toMatchObject({ id: 9, created: false })
  })

  it('fails when GitHub refuses the name yet the repository still cannot be found', async () => {
    const github = fakeGithub()
    github.override('POST /user/repos', { status: 422 })
    expect((await failure(find(github))).code).toBe('GITHUB_REPO_REQUEST_FAILED')
  })

  it('completes an unmarked repository this application created but never marked', async () => {
    const github = fakeGithub({ sessions: { id: 7, description: REPO_DESCRIPTION } })
    expect(await find(github)).toMatchObject({ id: 7, name: 'sessions', created: false })
    expect(github.repos.get('sessions')?.marker).toBe(ownMarker)
    const empty = fakeGithub({ sessions: { id: 8, description: REPO_DESCRIPTION, files: 'empty' } })
    expect(await find(empty)).toMatchObject({ id: 8, created: false })
  })

  it('does not complete a repository that holds other files, is public, or answers unexpectedly', async () => {
    const extra = fakeGithub({ sessions: { id: 7, description: REPO_DESCRIPTION, files: ['README.md', 'notes.txt'] } })
    expect(await find(extra)).toMatchObject({ name: 'sessions-2', created: true })
    expect(extra.repos.get('sessions')?.marker).toBeUndefined()
    const open = fakeGithub({ sessions: { id: 7, description: REPO_DESCRIPTION, private: false } })
    expect(await find(open)).toMatchObject({ name: 'sessions-2' })
    const invalid = fakeGithub({ sessions: { id: 7, description: REPO_DESCRIPTION, files: 'invalid' } })
    expect(await find(invalid)).toMatchObject({ name: 'sessions-2' })
    const broken = fakeGithub({ sessions: { id: 7, description: REPO_DESCRIPTION } })
    broken.override('GET /repos/octo/sessions/contents', { status: 500 })
    expect((await failure(find(broken))).code).toBe('GITHUB_REPO_REQUEST_FAILED')
  })

  it('refuses a created repository that is not private or not the viewer\'s', async () => {
    const open = fakeGithub()
    open.override('POST /user/repos', { status: 201, body: {
      id: 5, name: 'sessions', private: false, fork: false, description: null, default_branch: 'main', html_url: 'u',
      owner: { login: 'octo', id: 1, type: 'User' },
    } })
    expect((await failure(find(open))).code).toBe('GITHUB_REPO_MISMATCH')
    const stranger = fakeGithub()
    stranger.override('POST /user/repos', { status: 201, body: {
      id: 5, name: 'sessions', private: true, fork: false, description: null, default_branch: 'main', html_url: 'u',
      owner: { login: 'acme', id: 9, type: 'Organization' },
    } })
    expect((await failure(find(stranger))).code).toBe('GITHUB_REPO_MISMATCH')
    expect(stranger.calls.some(call => call.startsWith('PUT'))).toBe(false)
  })

  it('retries the marker write while GitHub initializes the new repository', async () => {
    const github = fakeGithub()
    github.override(/^PUT /u, { status: 404 })
    github.override(/^PUT /u, { status: 409 })
    await find(github)
    expect(github.sleeps).toEqual([1000, 1000])
    expect(github.repos.get('sessions')?.marker).toBe(ownMarker)
  })

  it('gives up on the marker write after three attempts or at once for a non-retryable status', async () => {
    const stuck = fakeGithub()
    for (let i = 0; i < 3; i += 1) stuck.override(/^PUT /u, { status: 404 })
    expect((await failure(find(stuck))).code).toBe('GITHUB_REPO_REQUEST_FAILED')
    expect(stuck.sleeps).toEqual([1000, 1000])
    const broken = fakeGithub()
    broken.override(/^PUT /u, { status: 500 })
    expect((await failure(find(broken))).message).toContain('HTTP 500')
    expect(broken.sleeps).toEqual([])
  })

  it('maps GitHub failures to coded errors', async () => {
    const code = async (setup: (github: Github) => void): Promise<string> => {
      const github = fakeGithub()
      setup(github)
      return (await failure(find(github))).code
    }
    expect(await code(g => g.override(/^GET /u, { status: 401 }))).toBe('GITHUB_REPO_UNAUTHORIZED')
    expect(await code(g => g.override(/^GET /u, new Error('offline')))).toBe('GITHUB_REPO_REQUEST_FAILED')
    expect(await code(g => g.override(/^GET /u, { status: 500 }))).toBe('GITHUB_REPO_REQUEST_FAILED')
    expect(await code(g => g.override('POST /user/repos', { status: 500 }))).toBe('GITHUB_REPO_REQUEST_FAILED')
    expect(await code((g) => {
      g.repos.set('sessions', { id: 1 })
      g.override(/^GET .*contents\//u, { status: 500 })
    })).toBe('GITHUB_REPO_REQUEST_FAILED')
    expect(await code((g) => {
      g.repos.set('sessions', marked({ id: 1 }))
      g.override('GET /repos/octo/sessions', { status: 200, body: { unexpected: true } })
    })).toBe('GITHUB_REPO_BAD_RESPONSE')
  })

  it('explains a creation refusal without claiming the cause', async () => {
    const github = fakeGithub()
    github.override('POST /user/repos', { status: 403 })
    expect((await failure(find(github))).message).toContain('lacks permission or a rate limit applies')
  })

  it('treats a non-JSON body as an unexpected response', async () => {
    const github = fakeGithub()
    const access: RepoAccess = {
      ...github.access, environment: { ...github.access.environment, fetch: () => Promise.resolve(new Response('<html>', { status: 200 })) },
    }
    expect((await failure(ensureRepo(access, viewer, 'sessions'))).code).toBe('GITHUB_REPO_BAD_RESPONSE')
  })

  it('forwards the cancellation signal and reports a cancelled request or wait as cancelled', async () => {
    const github = fakeGithub({ sessions: marked() })
    const controller = new AbortController()
    await ensureRepo(github.access, viewer, 'sessions', controller.signal)
    expect(github.inits.every(init => init?.signal === controller.signal)).toBe(true)
    controller.abort()
    const aborted: RepoAccess = {
      ...github.access, environment: { ...github.access.environment, fetch: () => Promise.reject(new Error('aborted')) },
    }
    expect((await failure(ensureRepo(aborted, viewer, 'sessions', controller.signal))).code).toBe('GITHUB_REPO_ABORTED')
    const waiting = fakeGithub()
    waiting.override(/^PUT /u, { status: 404 })
    const cancelling: RepoAccess = {
      ...waiting.access, environment: { ...waiting.access.environment, sleep: () => Promise.reject(new Error('stop')) },
    }
    expect((await failure(ensureRepo(cancelling, viewer, 'sessions'))).code).toBe('GITHUB_REPO_ABORTED')
  })
})

describe('assertRepoPrivate', () => {
  const repo: SyncRepo = { owner: 'octo', name: 'sessions', id: 7, ownerId: 1, defaultBranch: 'main', url: 'u', created: false }
  const check = (github: Github, ownerId = 1) => assertRepoPrivate(github.access, repo, ownerId)

  it('looks the repository up by id and accepts the same private repository', async () => {
    const github = fakeGithub({ sessions: marked() })
    await check(github)
    expect(github.calls).toEqual(['GET /repositories/7'])
  })

  it('refuses a repository that is no longer private', async () => {
    expect((await failure(check(fakeGithub({ sessions: marked({ private: false }) })))).code).toBe('GITHUB_REPO_PUBLIC')
    expect((await failure(check(fakeGithub({ sessions: marked({ visibility: 'internal' }) })))).code).toBe('GITHUB_REPO_PUBLIC')
  })

  it('refuses a repository whose id, owner, or fork status changed, or that another account now uses', async () => {
    const code = async (github: Github, ownerId?: number) => (await failure(check(github, ownerId))).code
    expect(await code(fakeGithub({ sessions: marked({ ownerId: 2 }) }))).toBe('GITHUB_REPO_MISMATCH')
    expect(await code(fakeGithub({ sessions: marked() }), 2)).toBe('GITHUB_REPO_MISMATCH')
    expect(await code(fakeGithub({ sessions: marked({ fork: true }) }))).toBe('GITHUB_REPO_MISMATCH')
    expect(await code(fakeGithub({ sessions: marked({ ownerType: 'Organization' }) }))).toBe('GITHUB_REPO_MISMATCH')
    const replaced = fakeGithub({ sessions: marked() })
    replaced.override('GET /repositories/7', { status: 200, body: {
      id: 8, name: 'sessions', private: true, fork: false, description: null, default_branch: 'main', html_url: 'u',
      owner: { login: 'octo', id: 1, type: 'User' },
    } })
    expect(await code(replaced)).toBe('GITHUB_REPO_MISMATCH')
  })

  it('treats a repository GitHub cannot confirm as unsafe', async () => {
    expect((await failure(check(fakeGithub()))).code).toBe('GITHUB_REPO_REQUEST_FAILED')
    const moved = fakeGithub({ sessions: marked() })
    moved.override('GET /repositories/7', { status: 301 })
    expect((await failure(check(moved))).code).toBe('GITHUB_REPO_REDIRECTED')
  })
})
