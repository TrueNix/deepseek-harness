/**
 * The session sync bundle as a profile composes it: the rows its patch inserts, applied as a bundle layer over a Host
 * with credentials, against an in-memory GitHub reached through `fetch`. The owner signs in with the device flow,
 * previews the upload, enables the timed sync, and runs a pass.
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include, { parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import * as SessionSync from '@deepseek-ai/dsh-session-sync'
import * as SessionSyncGithub from '@deepseek-ai/dsh-session-sync-github'
import SessionSyncController from '@deepseek-ai/dsh-session-sync-remote'
import type { SessionSyncView } from '@deepseek-ai/dsh-session-sync-remote/types'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  dependencies: Record<string, string>
  dsh: { bundle: { patch: string } }
}
const patches = parseEntryYaml(readFileSync(join(root, manifest.dsh.bundle.patch), 'utf8')) as PatchOptions[]
const rows = patches.flatMap(patch => patch.insert ?? [])

/** The plugin each row of the bundle patch names, as the Loader builtin that stands in for its installed package. */
const PLUGINS: Record<string, unknown> = {
  '@deepseek-ai/dsh-session-sync-github': SessionSyncGithub,
  '@deepseek-ai/dsh-session-sync': SessionSync,
  '@deepseek-ai/dsh-session-sync-remote': SessionSyncController,
  // The card runs in the browser Client; its Host entry has no behavior.
  '@deepseek-ai/dsh-client-ui-session-sync': { apply: (): void => {} },
}

let context: Context | undefined
let directory: string | undefined

afterEach(async () => {
  vi.unstubAllGlobals()
  await context?.fiber.dispose()
  context = undefined
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })

/** The GitHub endpoints the sign-in, the repository lookup, and an empty remote use. */
function fakeGithub() {
  const calls: string[] = []
  const repo = { id: 7, name: 'deepseek-harness-sessions', private: true, fork: false, description: null, default_branch: 'main',
    html_url: 'https://github.com/octo/deepseek-harness-sessions', owner: { login: 'octo', id: 1, type: 'User' } }
  let created = false
  let marker: string | undefined
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new Request(input).url
    const call = `${init?.method ?? 'GET'} ${url}`
    calls.push(call)
    if (call === 'POST https://github.com/login/device/code') {
      return json({ device_code: 'dev', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 })
    }
    if (call === 'POST https://github.com/login/oauth/access_token') return json({ access_token: 'gho_secret', scope: 'repo' })
    if (call === 'GET https://api.github.com/user') return json({ login: 'octo', id: 1 })
    if (call === `GET https://api.github.com/repos/octo/${repo.name}`) return created ? json(repo) : json({ message: 'Not Found' }, 404)
    if (call === 'POST https://api.github.com/user/repos') { created = true; return json(repo, 201) }
    if (call.startsWith(`PUT https://api.github.com/repos/octo/${repo.name}/contents/`)) {
      marker = (JSON.parse(init?.body as string) as { content: string }).content
      return json({}, 201)
    }
    if (call.startsWith(`GET https://api.github.com/repos/octo/${repo.name}/contents/`)) {
      return marker === undefined ? json({ message: 'Not Found' }, 404) : json({ encoding: 'base64', content: marker })
    }
    if (call.startsWith('GET https://api.github.com/repos/octo/') && call.includes('/git/trees/')) return json({ message: 'Not Found' }, 404)
    return json({ message: `unexpected ${call}` }, 500)
  }
  return { fetch, calls }
}

/** Boot the credential store, then apply the bundle patch over it as a profile layer. */
async function boot() {
  directory = await mkdtemp(join(tmpdir(), 'dsh-session-sync-bundle-'))
  const file = join(directory, 'cordis.yml')
  await writeFile(file, [
    '- name: cordis:credentials-local', '  config:', `    path: ${JSON.stringify(join(directory, '.credentials.yaml'))}`, '    watch: false',
  ].join('\n') + '\n')
  const layer: PatchOptions[] = patches.map(patch => ({
    ...patch,
    ...patch.insert === undefined ? {} : { insert: patch.insert.map(row => ({ ...row, name: `cordis:${row.name}` })) },
  }))
  const operator: PatchOptions = { id: 'session-sync-remote', config: { pollMs: 100, accountRefreshMs: 1_000, intervalMs: 1_000 } }
  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  // Outside the bundle: the session store and the Remote registry are other plugins of the Host.
  ctx.provide('sessionPersistence', { flush: async () => {}, list: async () => [] } as never)
  ctx.provide('typert', {} as never)
  ctx.provide('settings', {
    update: async (entryId: string, patch: Record<string, unknown>) => {
      const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === entryId)!
      await entry.update({ config: { ...entry.options.config as Record<string, unknown>, ...patch } })
      ctx.emit('app-boot/config-reload')
    },
  } as never)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins['credentials-local'] = LocalCredentialProvider
  for (const [name, plugin] of Object.entries(PLUGINS)) ctx.loader.builtins[name] = plugin
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(file).href, patches: [...layer, operator] } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  return ctx
}

describe('Session sync bundle', () => {
  it('inserts GitHub sign-in, the engine with its timer off, the Remote controller and the card, each a runtime dependency', () => {
    expect(rows).toEqual([
      { id: 'session-sync-github', name: '@deepseek-ai/dsh-session-sync-github', config: { clientId: 'Ov23li1PqEWhKQ4NS91e' } },
      { id: 'session-sync', name: '@deepseek-ai/dsh-session-sync', config: { autoSync: false } },
      { id: 'session-sync-remote', name: '@deepseek-ai/dsh-session-sync-remote' },
      { id: 'ui-session-sync', name: '@deepseek-ai/dsh-client-ui-session-sync' },
    ])
    for (const row of rows) expect(manifest.dependencies).toHaveProperty(row.name)
  })

  it('signs in with the device flow, previews and enables the timed sync, and syncs, without a token reaching the view', async () => {
    const github = fakeGithub()
    vi.stubGlobal('fetch', github.fetch)
    const ctx = await boot()
    const api = ctx.sessionSyncControl
    const views: SessionSyncView[] = []
    const stop = new AbortController()
    const following = (async () => { for await (const view of api.follow(stop.signal)) views.push(view) })()
    await vi.waitFor(() => { expect(views.at(-1)).toMatchObject({ signedIn: false, autoSync: false }) })

    const code = await api.beginLogin(AbortSignal.timeout(10_000))
    expect(code).toMatchObject({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device' })
    await vi.waitFor(() => { expect(views.at(-1)?.repo?.name).toBe('deepseek-harness-sessions') }, { timeout: 10_000 })
    expect(views.at(-1)).toMatchObject({ signedIn: true, account: { login: 'octo' } })
    expect(views.at(-1)?.login).toBeUndefined()

    await expect(api.setAutoSync(true)).rejects.toMatchObject({ code: 'sessionSync/preview-required' })
    expect(await api.preview(AbortSignal.timeout(10_000))).toEqual({ events: 0, bytes: 0, commits: 0, sessions: 0 })
    await api.setAutoSync(true)
    await vi.waitFor(() => { expect(views.at(-1)?.autoSync).toBe(true) })
    await vi.waitFor(() => { expect(views.at(-1)?.lastSyncAt).toBeTypeOf('number') }, { timeout: 10_000 })
    await api.syncNow(AbortSignal.timeout(10_000))

    stop.abort()
    await following
    expect(JSON.stringify(views)).not.toContain('gho_secret')
    // The engine's own timer stays off; the controller owns it.
    expect(ctx.sessionSync.status().running).toBe(false)

    await api.logout()
    expect(await ctx.sessionSyncGithub.status()).toEqual({ signedIn: false })
  }, 30_000)
})
