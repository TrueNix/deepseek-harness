import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import type {} from '@deepseek-ai/dsh-command-feedback'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as SessionSync from '../src/index.ts'
import { SyncRemoteConflictError } from '../src/index.ts'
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
