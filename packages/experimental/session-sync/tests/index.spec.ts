import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import type {} from '@deepseek-ai/dsh-command-feedback'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as SessionSync from '../src/index.ts'
import { SyncRemoteConflictError } from '../src/index.ts'
import { sealBundle } from '../src/credentials-sync.ts'
import { FakeRemote } from './fake-remote.ts'

async function compose(config: SessionSync.Config = { autoSync: false }) {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-plugin-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const remote = new FakeRemote()
  await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  ctx.provide('sessionSyncRemote', remote)
  const id = brandString<SessionId>('s1')
  const header: SessionHeader = { version: 4, id, createdAt: 1, isSeeded: false }
  const handle = await ctx.sessionPersistence.create(header)
  await handle.append([{ type: 'feedback/record', seq: SessionSeq(0), time: 1, data: { text: 'one' } }])
  await handle.close()
  const fiber = await ctx.plugin(SessionSync, SessionSync.Config(config))
  return { ctx, remote, fiber }
}

it('uploads on demand and reports the pass in its status', async () => {
  const { ctx, remote } = await compose()
  expect(ctx.sessionSync.status().running).toBe(false)
  expect(ctx.sessionSync.status().deviceId).toMatch(/^[0-9a-f-]{36}$/u)
  expect(ctx.sessionSync.status().lastSuccess).toBeUndefined()
  const report = await ctx.sessionSync.syncNow()
  expect(report).toMatchObject({ events: 1, commits: 1 })
  expect(remote.files.has('sessions/s1/manifest.json')).toBe(true)
  const status = ctx.sessionSync.status()
  expect(status.lastSuccess?.report).toEqual(report)
  expect(status.lastError).toBeUndefined()
})

it('previews an upload without storing it or touching the status', async () => {
  const { ctx, remote } = await compose()
  const preview = await ctx.sessionSync.preview()
  expect(preview).toMatchObject({ dryRun: true, events: 1 })
  expect(remote.files.size).toBe(0)
  expect(ctx.sessionSync.status().lastSuccess).toBeUndefined()
  expect(await ctx.sessionSync.syncNow()).toMatchObject({ dryRun: false, events: 1, bytes: preview.bytes })
})

it('lets a second call join the pass already running', async () => {
  const { ctx, remote } = await compose()
  const first = ctx.sessionSync.syncNow()
  const second = ctx.sessionSync.syncNow()
  expect(ctx.sessionSync.status().running).toBe(true)
  expect(await second).toBe(await first)
  expect(remote.commits).toHaveLength(1)
})

it('keeps the failure code and message in the status, and clears them after the next success', async () => {
  const { ctx, remote } = await compose()
  remote.commitFailures.push(new SyncRemoteConflictError('moved'), new SyncRemoteConflictError('moved'), new SyncRemoteConflictError('moved'), new SyncRemoteConflictError('moved'))
  await expect(ctx.sessionSync.syncNow()).rejects.toBeInstanceOf(SyncRemoteConflictError)
  expect(ctx.sessionSync.status().lastError).toMatchObject({ code: 'SYNC_REMOTE_CONFLICT', message: 'moved' })
  remote.commitFailures.push(new Error('plain failure'))
  await expect(ctx.sessionSync.syncNow()).rejects.toThrow('plain failure')
  expect(ctx.sessionSync.status().lastError).toMatchObject({ code: 'SYNC_FAILED', message: 'plain failure' })
  await ctx.sessionSync.syncNow()
  expect(ctx.sessionSync.status().lastError).toBeUndefined()
})

it('reports a failure that is not an Error by its text', async () => {
  const { ctx, remote } = await compose()
  remote.commitFailures.push('text failure' as unknown as Error)
  await expect(ctx.sessionSync.syncNow()).rejects.toBe('text failure')
  expect(ctx.sessionSync.status().lastError).toMatchObject({ code: 'SYNC_FAILED', message: 'text failure' })
})

it('runs a pass on a timer, records a timed failure without throwing, and stops when disposed', async () => {
  const { ctx, remote, fiber } = await compose({ autoSync: true, intervalMs: 20 })
  await vi.waitFor(() => { expect(remote.commits).toHaveLength(1) })
  for (let i = 0; i < 50; i += 1) remote.commitFailures.push(new Error('commit down'))
  const handle = await ctx.sessionPersistence.open(brandString<SessionId>('s1'), 'write')
  await handle.append([{ type: 'feedback/record', seq: SessionSeq(1), time: 2, data: { text: 'two' } }])
  await handle.close()
  await vi.waitFor(() => { expect(ctx.sessionSync.status().lastError?.message).toBe('commit down') })
  await fiber.dispose()
  const listings = remote.listings
  await new Promise(resolve => setTimeout(resolve, 80))
  expect(remote.listings).toBe(listings)
})

it('refuses limits that are not positive integers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-config-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  ctx.provide('sessionSyncRemote', new FakeRemote())
  interface Limits { intervalMs?: number; maxSegmentEvents?: number; maxCommitBytes?: number; conflictRetries?: number }
  const start = (limits: Limits) => SessionSync.apply(ctx, SessionSync.Config({ autoSync: false, ...limits }))
  await expect(start({ intervalMs: 0 })).rejects.toThrow('intervalMs must be a positive safe integer')
  await expect(start({ maxSegmentEvents: 1.5 })).rejects.toThrow('maxSegmentEvents')
  await expect(start({ maxCommitBytes: -1 })).rejects.toThrow('maxCommitBytes')
  await expect(start({ conflictRetries: -1 })).rejects.toThrow('conflictRetries must be a non-negative safe integer')
  await expect(start({ conflictRetries: 0 })).resolves.toBeUndefined()
})

it('has the documented defaults', () => {
  expect(SessionSync.Config({})).toEqual({
    autoSync: false, intervalMs: 60_000, maxSegmentEvents: 2_000, maxCommitBytes: 20 * 1024 * 1024, conflictRetries: 3,
  })
})

it('pulls what another device pushed, importing through the session services when the application has them', async () => {
  const { ctx, remote } = await compose()
  await ctx.sessionSync.syncNow()
  // A session only the remote holds: copy s1 under another id by rewriting its manifest and segment paths.
  const manifestJson = JSON.parse(Buffer.from(remote.files.get('sessions/s1/manifest.json') as Uint8Array).toString('utf8')) as {
    header: { id: string }
    segments: Array<{ path: string }>
  }
  const segmentBytes = remote.files.get(manifestJson.segments[0]?.path ?? '') as Uint8Array
  const copiedPath = 'sessions/s2/seg-000000000-000000000.jsonl.zst'
  remote.files.set(copiedPath, segmentBytes)
  remote.files.set('sessions/s2/manifest.json', Buffer.from(JSON.stringify({
    ...manifestJson, header: { ...manifestJson.header, id: 's2' }, segments: [{ ...manifestJson.segments[0], path: copiedPath }],
  })))
  // Without session services the import is reported as failed and nothing is created.
  const missing = await ctx.sessionSync.pullNow()
  expect(missing.sessions.find(outcome => outcome.id === 's2')).toMatchObject({ status: 'failed' })
  expect(ctx.sessionSync.status().lastPull?.report).toEqual(missing)
  const created: string[] = []
  const services = {
    sessionData: { create: (header: { id: string }) => { created.push(header.id); return Promise.resolve({}) } },
    agents: { createFromData: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
  }
  const get = vi.spyOn(ctx, 'get').mockImplementation(((key: string) => (key === 'sessionData' || key === 'agents' ? services[key] : undefined)) as never)
  const result = await ctx.sessionSync.sync()
  get.mockRestore()
  expect(created).toEqual(['s2'])
  expect(result.pull.sessions.find(outcome => outcome.id === 's2')).toMatchObject({ status: 'imported' })
  expect(result.push).toMatchObject({ dryRun: false })
})

it('skips the push when the pull fails', async () => {
  const { ctx, remote } = await compose()
  remote.listFailure = new Error('offline')
  await expect(ctx.sessionSync.sync()).rejects.toThrow('offline')
  expect(ctx.sessionSync.status().lastError).toMatchObject({ code: 'SYNC_FAILED' })
  expect(remote.commits).toEqual([])
})

it('syncs API keys after the sessions once a passphrase is set, and shows a key sync failure without failing the pass', async () => {
  const { ctx, remote } = await compose()
  expect((await ctx.sessionSync.sync()).credentials).toBeUndefined()
  await ctx.credentials.modifyRecord(credentialKey('llm-deepseek', 'default'), () => Promise.resolve({ kind: 'api-key', key: 'sk-a' }))
  await ctx.sessionSync.credentials.setPassphrase('correct horse')
  expect(await ctx.sessionSync.credentials.status()).toEqual({ passphraseSet: true })
  expect((await ctx.sessionSync.sync()).credentials).toEqual({ applied: 0, uploaded: 1 })
  expect(remote.files.has('credentials/bundle.json')).toBe(true)
  expect(await ctx.sessionSync.credentials.sync()).toEqual({ applied: 0, uploaded: 0 })
  // Another device re-encrypted the bundle under a different passphrase.
  remote.files.set('credentials/bundle.json', await sealBundle({ records: [], refs: [] }, 'other passphrase', 'device-x', 1))
  const result = await ctx.sessionSync.sync()
  expect(result.credentials).toBeUndefined()
  expect(ctx.sessionSync.status().lastError).toMatchObject({ code: 'SYNC_PASSPHRASE_INVALID' })
  await ctx.sessionSync.credentials.clearPassphrase()
  expect(await ctx.sessionSync.credentials.status()).toEqual({ passphraseSet: false })
})

it('takes a session over and lists who holds it', async () => {
  const { ctx } = await compose()
  await ctx.sessionSync.syncNow()
  const holders = await ctx.sessionSync.holders()
  expect(holders).toEqual([{ id: 's1', holder: ctx.sessionSync.status().deviceId, heldHere: true, at: expect.any(Number) as unknown }])
  expect(await ctx.sessionSync.continueHere('s1')).toEqual({ status: 'held' })
  const controller = new AbortController()
  expect(await ctx.sessionSync.holders(controller.signal)).toHaveLength(1)
  expect(await ctx.sessionSync.continueHere('s1', controller.signal)).toEqual({ status: 'held' })
})

it('takes over a session another device continued last', async () => {
  const { ctx, remote } = await compose()
  await ctx.sessionSync.syncNow()
  const path = 'sessions/s1/manifest.json'
  const manifest = JSON.parse(Buffer.from(remote.files.get(path) as Uint8Array).toString('utf8')) as { lease: { device: string; at: number } }
  manifest.lease = { device: 'device-other', at: 5 }
  remote.files.set(path, Buffer.from(JSON.stringify(manifest)))
  expect(await ctx.sessionSync.continueHere('s1')).toEqual({ status: 'taken', previousHolder: 'device-other' })
})
