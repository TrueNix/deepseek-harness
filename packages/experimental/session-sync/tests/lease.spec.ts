import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-command-feedback'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { ContinueHere } from '../src/lease.ts'
import { decodeManifest, manifestPath } from '../src/layout.ts'
import { SessionPuller } from '../src/pull.ts'
import type { SessionImporter } from '../src/pull.ts'
import { SessionPusher } from '../src/push.ts'
import { SyncRemoteConflictError } from '../src/remote.ts'
import { FakeRemote } from './fake-remote.ts'

const limits = { maxSegmentEvents: 5, maxCommitBytes: 10_000_000, conflictRetries: 2 }
const event = (seq: number, text = `remark ${seq}`): SessionEvent<'feedback/record'> => ({
  type: 'feedback/record', seq: SessionSeq(seq), time: seq + 1, data: { text },
})
const idOf = (name: string): SessionId => brandString<SessionId>(name)

async function device(remote: FakeRemote, name: string, busy = false) {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-lease-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
  const persistence = ctx.sessionPersistence
  let clock = 100
  const importer: SessionImporter = {
    async create(header, events) {
      const handle = await persistence.create(header)
      await handle.append(events)
      await handle.close()
    },
    async append(id, events) {
      if (busy) return false
      const handle = await persistence.open(id, 'write')
      await handle.append(events)
      await handle.close()
      return true
    },
  }
  const pusher = new SessionPusher({ persistence, remote, deviceId: name, limits, now: () => (clock += 1) })
  const puller = new SessionPuller({ persistence, remote, importer })
  const lease = new ContinueHere({ puller, pusher, remote, deviceId: name, conflictRetries: 2, now: () => (clock += 1) })
  async function write(sessionName: string, from: number, to: number, text?: string): Promise<void> {
    const id = idOf(sessionName)
    const events = Array.from({ length: to - from }, (_, index) => event(from + index, text))
    const handle = from === 0
      ? await persistence.create({ version: 4, id, createdAt: 1, isSeeded: false })
      : await persistence.open(id, 'write')
    await handle.append(events)
    await handle.close()
  }
  return { persistence, write, pusher, puller, lease }
}

const holderOf = (remote: FakeRemote, name: string) => decodeManifest(remote.files.get(manifestPath(name)) as Uint8Array)?.lease?.device

describe('ContinueHere', () => {
  it('records the pushing device as the holder', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 2)
    await a.pusher.pushOnce()
    expect(holderOf(remote, 's1')).toBe('device-a')
    expect(await a.lease.holders()).toEqual([{ id: 's1', holder: 'device-a', heldHere: true, at: expect.any(Number) as unknown }])
  })

  it('takes a session over without asking, after bringing it level with the remote', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 3)
    await a.pusher.pushOnce()
    const b = await device(remote, 'device-b')
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'taken', previousHolder: 'device-a' })
    expect(holderOf(remote, 's1')).toBe('device-b')
    const handle = await b.persistence.open(idOf('s1'), 'read')
    expect((await handle.read(0)).events).toHaveLength(3)
    await handle.close()
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'held' })
    expect((await a.lease.holders())[0]).toMatchObject({ holder: 'device-b', heldHere: false })
    // Device a continues afterwards and takes it back, receiving nothing new.
    expect(await a.lease.continueHere('s1')).toEqual({ status: 'taken', previousHolder: 'device-b' })
  })

  it('uploads local events and takes the lease when this device is ahead', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 2)
    await a.pusher.pushOnce()
    const b = await device(remote, 'device-b')
    await b.puller.pullOnce()
    await b.write('s1', 2, 4)
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'taken', previousHolder: 'device-a' })
    expect(decodeManifest(remote.files.get(manifestPath('s1')) as Uint8Array)).toMatchObject({ eventCount: 4, lease: { device: 'device-b' } })
  })

  it('forks instead of overwriting when the histories differ', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-aaaaaaaa')
    await a.write('s1', 0, 2)
    await a.pusher.pushOnce()
    const b = await device(remote, 'device-b')
    await b.write('s1', 0, 2, 'other')
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'forked', forkId: 's1-device-a' })
    expect(holderOf(remote, 's1')).toBe('device-aaaaaaaa')
  })

  it('reports sessions it cannot take over', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    expect(await a.lease.continueHere('missing')).toMatchObject({ status: 'failed' })
    remote.files.set('sessions/odd/manifest.json', Buffer.from('nope'))
    expect(await a.lease.continueHere('odd')).toMatchObject({ status: 'unsupported' })
    await a.write('s1', 0, 1)
    await a.pusher.pushOnce()
    // Another process holds the local session for writing, so the events it lacks cannot be appended.
    const b = await device(remote, 'device-b', true)
    await b.puller.pullOnce()
    await a.write('s1', 1, 2)
    await a.pusher.pushOnce()
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'busy' })
  })

  it('reports a session that vanished from the remote between the pull and the takeover', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 1)
    await a.pusher.pushOnce()
    const b = await device(remote, 'device-b')
    const read = remote.read.bind(remote)
    let manifestReads = 0
    remote.read = async (path: string) => {
      if (path === manifestPath('s1')) manifestReads += 1
      return manifestReads > 1 ? undefined : read(path)
    }
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'not-synced' })
  })

  it('stops with the cancellation', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 1)
    await a.pusher.pushOnce()
    const b = await device(remote, 'device-b')
    const controller = new AbortController()
    remote.read = () => {
      controller.abort()
      return Promise.reject(new Error('aborted'))
    }
    await expect(b.lease.continueHere('s1', controller.signal)).rejects.toThrow('aborted')
  })

  it('retries a manifest update that raced another device and gives up after the retry limit', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 1)
    await a.pusher.pushOnce()
    const b = await device(remote, 'device-b')
    await b.puller.pullOnce()
    remote.commitFailures.push(FakeRemote.conflict())
    expect(await b.lease.continueHere('s1')).toMatchObject({ status: 'taken' })
    const c = await device(remote, 'device-c')
    await c.puller.pullOnce()
    remote.commitFailures.push(FakeRemote.conflict(), FakeRemote.conflict(), FakeRemote.conflict())
    await expect(c.lease.continueHere('s1')).rejects.toBeInstanceOf(SyncRemoteConflictError)
    remote.commitFailures.length = 0
    remote.commitFailures.push(new Error('offline'))
    await expect(c.lease.continueHere('s1')).rejects.toThrow('offline')
  })

  it('lists no holder for a manifest it cannot read', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    remote.files.set('sessions/odd/manifest.json', Buffer.from('nope'))
    remote.files.set('sessions/orphan/seg.zst', Buffer.from('x'))
    expect(await a.lease.holders()).toEqual([])
  })
})

describe('manifests written before leases existed', () => {
  const stripLease = (remote: FakeRemote, name: string): void => {
    const manifest = JSON.parse(Buffer.from(remote.files.get(manifestPath(name)) as Uint8Array).toString('utf8')) as Record<string, unknown>
    delete manifest.lease
    remote.files.set(manifestPath(name), Buffer.from(JSON.stringify(manifest)))
  }

  it('treat the last writer as the holder', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 1)
    await a.pusher.pushOnce()
    stripLease(remote, 's1')
    expect(await a.lease.holders()).toEqual([{ id: 's1', holder: 'device-a', heldHere: true, at: expect.any(Number) as unknown }])
    const b = await device(remote, 'device-b')
    expect(await b.lease.continueHere('s1')).toEqual({ status: 'taken', previousHolder: 'device-a' })
  })
})
