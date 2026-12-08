import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-command-feedback'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { decodeManifest, manifestPath } from '../src/layout.ts'
import { forkId, SessionPuller } from '../src/pull.ts'
import type { SessionImporter } from '../src/pull.ts'
import { SessionPusher } from '../src/push.ts'
import { FakeRemote } from './fake-remote.ts'

const limits = { maxSegmentEvents: 2, maxCommitBytes: 10_000_000, conflictRetries: 1 }

const event = (seq: number, text = `remark ${seq}`): SessionEvent<'feedback/record'> => ({
  type: 'feedback/record', seq: SessionSeq(seq), time: seq + 1, data: { text },
})

const idOf = (name: string): SessionId => brandString<SessionId>(name)

/** The event count a lying snapshot reports. */
function reportedCount(counts: 'zero' | 'inflated' | undefined): number {
  return counts === 'zero' ? 0 : 99
}

/** One device: its own persistence, a pusher, and a puller over the shared remote. */
async function device(remote: FakeRemote, name: string, options: { counts?: 'hidden' | 'zero' | 'inflated'; busy?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-pull-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
  const real = ctx.sessionPersistence
  // Reads without a cheap event count make the puller count by reading.
  const persistence: SessionPersistence = options.counts === undefined
    ? real
    : Object.create(real, {
      list: {
        value: async (...args: Parameters<SessionPersistence['list']>) => (await real.list(...args)).map(({ eventCount: _count, ...rest }) => (
          options.counts === 'hidden' ? rest : { ...rest, eventCount: reportedCount(options.counts) }
        )),
      },
    }) as SessionPersistence
  const importer: SessionImporter = {
    async create(header, events) {
      const handle = await real.create(header)
      await handle.append(events)
      await handle.close()
    },
    async append(id, events) {
      if (options.busy === true) return false
      try {
        const handle = await real.open(id, 'write')
        await handle.append(events)
        await handle.close()
        return true
      } catch (error) {
        if (error instanceof SessionAlreadyOwnedError) return false
        throw error
      }
    },
  }
  async function write(
    sessionName: string, from: number, to: number, text?: (seq: number) => string | undefined, markerTime?: number,
  ): Promise<void> {
    const id = idOf(sessionName)
    const events = Array.from({ length: to - from }, (_, index): SessionEvent => (from + index === 2 && markerTime !== undefined
      ? { type: 'session/end-seed', seq: SessionSeq(2), time: markerTime, data: {} }
      : event(from + index, text?.(from + index))))
    if (from === 0) {
      const header: SessionHeader = { version: 4, id, createdAt: 1, cwd: '/work', isSeeded: false }
      const handle = await real.create(header)
      await handle.append(events)
      await handle.close()
    } else {
      const handle = await real.open(id, 'write')
      await handle.append(events)
      await handle.close()
    }
  }
  const count = async (sessionName: string): Promise<number> => {
    const handle = await real.open(idOf(sessionName), 'read')
    try {
      return (await handle.read(0)).events.length
    } finally {
      await handle.close()
    }
  }
  return {
    persistence: real, write, count,
    push: () => new SessionPusher({ persistence: real, remote, deviceId: name, limits, now: () => 5 }).pushOnce(),
    pull: (signal?: AbortSignal) => new SessionPuller({ persistence, remote, importer }).pullOnce(signal),
  }
}

/** A manifest edited as loose JSON, to build damaged remotes. */
type Loose = Record<string, unknown> & { segments: Array<Record<string, unknown>> }

function editManifest(remote: FakeRemote, name: string, change: (manifest: Loose) => void): void {
  const path = manifestPath(name)
  const manifest = JSON.parse(Buffer.from(remote.files.get(path) as Uint8Array).toString('utf8')) as Loose
  change(manifest)
  remote.files.set(path, Buffer.from(JSON.stringify(manifest)))
}

describe('SessionPuller', () => {
  it('imports a session that exists only on the remote, across segments', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 5)
    await a.push()
    const b = await device(remote, 'device-b')
    const report = await b.pull()
    expect(report).toEqual({ sessions: [{ id: 's1', status: 'imported', events: 5 }], events: 5 })
    expect(await b.count('s1')).toBe(5)
    expect((await b.persistence.stat(idOf('s1')))?.header).toMatchObject({ id: 's1', cwd: '/work', createdAt: 1 })
  })

  it('reports an identical session as unchanged and a longer local one as ahead', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 3)
    await a.push()
    expect((await a.pull()).sessions).toEqual([{ id: 's1', status: 'unchanged' }])
    await a.write('s1', 3, 4)
    expect((await a.pull()).sessions).toEqual([{ id: 's1', status: 'ahead' }])
  })

  it('appends only the missing events to a session that is behind, counting by reading when needed', async () => {
    for (const counts of [undefined, 'hidden'] as const) {
      const remote = new FakeRemote()
      const a = await device(remote, 'device-a')
      await a.write('s1', 0, 3)
      await a.push()
      const b = await device(remote, 'device-b', counts === undefined ? {} : { counts })
      await b.pull()
      await a.write('s1', 3, 8)
      await a.push()
      expect((await b.pull()).sessions).toEqual([{ id: 's1', status: 'updated', events: 5 }])
      expect(await b.count('s1')).toBe(8)
    }
  })

  it('reports a session whose local log cannot take the remote events as failed', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 2)
    await a.push()
    const b = await device(remote, 'device-b', { counts: 'zero' })
    await b.write('s1', 0, 2)
    expect((await b.pull()).sessions[0]).toMatchObject({ id: 's1', status: 'failed' })
  })

  it('forks when the local log is shorter than its reported length', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 5)
    await a.push()
    const b = await device(remote, 'device-b', { counts: 'inflated' })
    await b.write('s1', 0, 2)
    expect((await b.pull()).sessions[0]).toMatchObject({ id: 's1', status: 'forked' })
  })

  it('keeps the parent session of an imported header and passes the signal through', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    const handle = await a.persistence.create({ version: 4, id: idOf('child'), createdAt: 1, parentSession: idOf('parent'), isSeeded: false,
      origin: 'side', delegationDepth: 1, agentPreset: 'preset-a',
    })
    await handle.append([event(0)])
    await handle.close()
    await a.push()
    const b = await device(remote, 'device-b')
    const controller = new AbortController()
    expect((await b.pull(controller.signal)).sessions).toEqual([{ id: 'child', status: 'imported', events: 1 }])
    expect((await b.pull(controller.signal)).sessions).toEqual([{ id: 'child', status: 'unchanged' }])
    expect((await b.persistence.stat(idOf('child')))?.header).toMatchObject({
      parentSession: 'parent', origin: 'side', delegationDepth: 1, agentPreset: 'preset-a',
    })
  })

  it('reports a failure that is not an Error by its text', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 1)
    await a.push()
    const failing = new SessionPuller({
      persistence: (await device(remote, 'device-b')).persistence,
      remote,
      // The engine must also survive an importer that rejects with a plain value.
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors
      importer: { create: () => Promise.reject('plain failure'), append: () => Promise.resolve(true) },
    })
    expect((await failing.pullOnce()).sessions).toEqual([{ id: 's1', status: 'failed', message: 'plain failure' }])
  })

  it('imports a diverged remote history under a derived id, once, and keeps both histories', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-aaaaaaaa')
    await a.write('s1', 0, 3)
    await a.push()
    const b = await device(remote, 'device-b')
    await b.pull()
    await a.write('s1', 3, 4)
    await a.push()
    // Device b added a different fourth event while offline.
    await b.write('s1', 3, 4, () => 'other')
    const manifest = decodeManifest(remote.files.get(manifestPath('s1')) as Uint8Array)
    const target = forkId('s1', manifest as NonNullable<typeof manifest>)
    expect(target).toBe('s1-device-a')
    const first = await b.pull()
    expect(first.sessions).toEqual([{ id: 's1', status: 'forked', forkId: target, events: 4 }])
    expect(await b.count('s1')).toBe(4)
    expect(await b.count(target)).toBe(4)
    expect((await b.pull()).sessions).toEqual([{ id: 's1', status: 'forked', forkId: target, events: 0 }])
    expect(first.events).toBe(4)
  })

  it('does not fork when two devices differ only by the resume marker each appended on restore', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 3, undefined, 100)
    await a.push()
    const b = await device(remote, 'device-b')
    await b.write('s1', 0, 5, undefined, 200)
    expect((await b.pull()).sessions).toEqual([{ id: 's1', status: 'ahead' }])
    await b.push()
    expect((await a.pull()).sessions).toEqual([{ id: 's1', status: 'updated', events: 2 }])
    expect(await a.count('s1')).toBe(5)
  })

  it('forks when only one side holds a resume marker', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 3)
    await a.push()
    const b = await device(remote, 'device-b')
    await b.write('s1', 0, 4, undefined, 200)
    expect((await b.pull()).sessions[0]).toMatchObject({ id: 's1', status: 'forked' })
  })

  it('forks when the local log is shorter but not a prefix of the remote', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 4)
    await a.push()
    const b = await device(remote, 'device-b')
    await b.write('s1', 0, 2, seq => (seq === 1 ? 'other' : undefined))
    const report = await b.pull()
    expect(report.sessions[0]).toMatchObject({ id: 's1', status: 'forked' })
  })

  it('leaves a session another process is writing and reports it busy', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 3)
    await a.push()
    const b = await device(remote, 'device-b', { busy: true })
    await b.pull()
    await a.write('s1', 3, 5)
    await a.push()
    expect((await b.pull()).sessions).toEqual([{ id: 's1', status: 'busy' }])
    expect(await b.count('s1')).toBe(3)
  })

  it('reports sessions it cannot import without stopping the pass', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    for (const name of ['good', 'inherited', 'oldformat', 'empty']) await a.write(name, 0, 1)
    await a.push()
    const patch = (name: string, change: (manifest: Loose) => void): void => { editManifest(remote, name, change) }
    patch('good', (manifest) => {
      const { delegationDepth: _depth, ...rest } = manifest.header as Record<string, unknown>
      manifest.header = rest
    })
    patch('inherited', (manifest) => { manifest.inheritedEventCount = 1 })
    patch('oldformat', (manifest) => { manifest.header = { ...(manifest.header as object), version: 3 } })
    patch('empty', (manifest) => {
      manifest.eventCount = 0
      manifest.headHash = null
      manifest.segments = []
    })
    remote.files.set('sessions/garbled/manifest.json', Buffer.from('nope'))
    remote.files.set('sessions/orphan/seg.zst', Buffer.from('x'))
    remote.files.set('sessions/%E0%A4%A/manifest.json', Buffer.from('nope'))
    const b = await device(remote, 'device-b')
    const byId = Object.fromEntries((await b.pull()).sessions.map(outcome => [outcome.id, outcome]))
    expect(byId.good).toMatchObject({ status: 'imported' })
    expect(byId.inherited).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('inherited') as unknown })
    expect(byId.oldformat).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('header') as unknown })
    expect(byId.empty).toEqual({ id: 'empty', status: 'unchanged' })
    expect(byId.garbled).toMatchObject({ status: 'unsupported', reason: expect.stringContaining('manifest') as unknown })
    expect(byId.orphan).toMatchObject({ status: 'failed', message: expect.stringContaining('no manifest') as unknown })
    expect(byId['%E0%A4%A']).toMatchObject({ status: 'failed' })
  })

  it('fails one session whose segments are damaged and still pulls the others', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    for (const [name, to] of [['bad-hash', 2], ['missing', 2], ['gap', 5], ['short', 5], ['fine', 1]] as const) await a.write(name, 0, to)
    await a.push()
    editManifest(remote, 'bad-hash', (manifest) => { manifest.segments[0]!.sha256 = 'f'.repeat(64) })
    editManifest(remote, 'missing', (manifest) => { remote.files.delete(manifest.segments[0]!.path as string) })
    editManifest(remote, 'gap', (manifest) => { manifest.segments.splice(1, 1) })
    editManifest(remote, 'short', (manifest) => { manifest.eventCount = 9 })
    const b = await device(remote, 'device-b')
    const byId = Object.fromEntries((await b.pull()).sessions.map(outcome => [outcome.id, outcome]))
    expect(byId['bad-hash']).toMatchObject({ status: 'failed', message: expect.stringContaining('hash') as unknown })
    expect(byId.missing).toMatchObject({ status: 'failed', message: expect.stringContaining('missing') as unknown })
    expect(byId.gap).toMatchObject({ status: 'failed', message: expect.stringContaining('contiguous') as unknown })
    expect(byId.short).toMatchObject({ status: 'failed', message: expect.stringContaining('cover') as unknown })
    expect(byId.fine).toMatchObject({ status: 'imported' })
  })

  it('stops with the cancellation instead of recording a failed session', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.write('s1', 0, 1)
    await a.push()
    const b = await device(remote, 'device-b')
    const controller = new AbortController()
    const read = remote.read.bind(remote)
    remote.read = (path: string) => {
      controller.abort()
      return read(path).then(() => Promise.reject(new Error('aborted')))
    }
    await expect(b.pull(controller.signal).then(() => 'done', () => 'aborted')).resolves.toBe('aborted')
  })

  it('propagates a failure to list the remote', async () => {
    const remote = new FakeRemote()
    remote.listFailure = new Error('offline')
    const b = await device(remote, 'device-b')
    await expect(b.pull()).rejects.toThrow('offline')
  })
})
