import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-command-feedback'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { eventHash } from '../src/canonical.ts'
import { decodeManifest, encodeManifest, manifestPath, SYNC_LAYOUT_VERSION } from '../src/layout.ts'
import type { SessionManifest } from '../src/layout.ts'
import { SessionPusher } from '../src/push.ts'
import type { PushLimits } from '../src/push.ts'
import { SyncRemoteConflictError } from '../src/remote.ts'
import { FakeRemote } from './fake-remote.ts'

const limits: PushLimits = { maxSegmentEvents: 100, maxCommitBytes: 10_000_000, conflictRetries: 2 }

const event = (seq: number): SessionEvent<'feedback/record'> => ({ type: 'feedback/record', seq: SessionSeq(seq), time: seq + 1, data: { text: `remark ${seq}` } })

async function fixture(overrides: Partial<PushLimits> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-push-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
  const remote = new FakeRemote()
  let clock = 1000
  const pusher = (deviceId = 'device-a') => new SessionPusher({
    persistence: ctx.sessionPersistence, remote, deviceId, limits: { ...limits, ...overrides }, now: () => (clock += 1),
  })
  /** Create session `name` holding events `from` up to `to`, or add them to an existing one. */
  async function write(name: string, from: number, to: number, make: (seq: number) => SessionEvent = event): Promise<SessionId> {
    const id = brandString<SessionId>(name)
    const events = Array.from({ length: to - from }, (_, index) => make(from + index))
    if (from === 0) {
      const header: SessionHeader = { version: 4, id, createdAt: 1, isSeeded: false }
      const handle = await ctx.sessionPersistence.create(header)
      await handle.append(events)
      await handle.close()
    } else {
      const handle = await ctx.sessionPersistence.open(id, 'write')
      await handle.append(events)
      await handle.close()
    }
    return id
  }
  const manifestOf = (name: string): SessionManifest | undefined => {
    const bytes = remote.files.get(manifestPath(name))
    return bytes === undefined ? undefined : decodeManifest(bytes)
  }
  return { ctx, remote, pusher, write, manifestOf }
}

const decodeSegment = (bytes: Uint8Array): unknown[] =>
  zstdDecompressSync(bytes).toString('utf8').trim().split('\n').map(line => JSON.parse(line) as unknown)

describe('SessionPusher', () => {
  it('uploads a new session as a segment and a manifest in one commit', async () => {
    const f = await fixture()
    await f.write('s1', 0, 3)
    const report = await f.pusher().pushOnce()
    expect(report).toMatchObject({ events: 3, commits: 1, sessions: [{ id: 's1', status: 'pushed', events: 3 }] })
    const manifest = f.manifestOf('s1')
    expect(manifest).toMatchObject({
      layout: SYNC_LAYOUT_VERSION, sessionFormatVersion: 4, eventCount: 3, writer: 'device-a', inheritedEventCount: 0,
      header: { id: 's1', version: 4, isSeeded: false },
    })
    expect(manifest?.headHash).toBe(eventHash(event(2)))
    expect(manifest?.segments).toHaveLength(1)
    const segment = f.remote.files.get(manifest?.segments[0]?.path ?? '')
    expect(decodeSegment(segment as Uint8Array)).toEqual([event(0), event(1), event(2)])
    expect(f.remote.commits[0]?.paths).toEqual(expect.arrayContaining([manifest?.segments[0]?.path, manifestPath('s1')]))
  })

  it('plans a dry run without storing anything or remembering revisions', async () => {
    const f = await fixture()
    await f.write('s1', 0, 3)
    const pusher = f.pusher()
    const preview = await pusher.pushOnce(undefined, true)
    expect(preview).toMatchObject({ dryRun: true, events: 3, commits: 1, sessions: [{ id: 's1', status: 'pushed', events: 3 }] })
    expect(preview.bytes).toBeGreaterThan(0)
    expect(f.remote.commits).toEqual([])
    const real = await pusher.pushOnce()
    expect(real).toMatchObject({ dryRun: false, events: 3, bytes: preview.bytes })
    expect(f.remote.commits).toHaveLength(1)
  })

  it('does nothing and makes no network request for a session whose revision did not change', async () => {
    const f = await fixture()
    await f.write('s1', 0, 2)
    const pusher = f.pusher()
    await pusher.pushOnce()
    const requests = f.remote.listings + f.remote.reads + f.remote.commits.length
    expect(await pusher.pushOnce()).toEqual({ sessions: [], events: 0, commits: 0, bytes: 0, dryRun: false })
    expect(f.remote.listings + f.remote.reads + f.remote.commits.length).toBe(requests)
  })

  it('uploads only the events the remote lacks and extends the manifest', async () => {
    const f = await fixture()
    await f.write('s1', 0, 2)
    const pusher = f.pusher()
    await pusher.pushOnce()
    await f.write('s1', 2, 5)
    const report = await pusher.pushOnce()
    expect(report.sessions).toEqual([{ id: 's1', status: 'pushed', events: 3 }])
    const manifest = f.manifestOf('s1')
    expect(manifest?.eventCount).toBe(5)
    expect(manifest?.segments.map(segment => [segment.first, segment.last])).toEqual([[0, 1], [2, 4]])
    expect(decodeSegment(f.remote.files.get(manifest?.segments[1]?.path ?? '') as Uint8Array)).toEqual([event(2), event(3), event(4)])
  })

  it('resumes from the remote manifest after a restart without re-uploading', async () => {
    const f = await fixture()
    await f.write('s1', 0, 4)
    await f.pusher().pushOnce()
    const commits = f.remote.commits.length
    const restarted = await f.pusher().pushOnce()
    expect(restarted.sessions).toEqual([{ id: 's1', status: 'unchanged' }])
    expect(f.remote.commits).toHaveLength(commits)
  })

  it('splits a long session into segments and groups them into commits by size', async () => {
    const f = await fixture({ maxSegmentEvents: 2, maxCommitBytes: 1 })
    await f.write('s1', 0, 5)
    await f.write('s2', 0, 1)
    const report = await f.pusher().pushOnce()
    expect(report.events).toBe(6)
    expect(report.commits).toBe(4)
    expect(f.manifestOf('s1')?.segments.map(segment => [segment.first, segment.last])).toEqual([[0, 1], [2, 3], [4, 4]])
    expect(f.manifestOf('s1')?.eventCount).toBe(5)
  })

  it('packs several small units into one commit and keeps each session\'s newest manifest', async () => {
    const f = await fixture({ maxSegmentEvents: 2 })
    await f.write('s1', 0, 4)
    const report = await f.pusher().pushOnce()
    expect(report.commits).toBe(1)
    const paths = f.remote.commits[0]?.paths ?? []
    expect(paths.filter(path => path.endsWith('manifest.json'))).toHaveLength(1)
    expect(paths.filter(path => path.includes('/seg-'))).toHaveLength(2)
    expect(f.manifestOf('s1')?.segments).toHaveLength(2)
  })

  it('reports a session the remote is ahead of as behind, and uploads nothing for it', async () => {
    const f = await fixture()
    await f.write('s1', 0, 2)
    f.remote.files.set(manifestPath('s1'), encodeManifest({
      layout: SYNC_LAYOUT_VERSION, sessionFormatVersion: 4, header: { id: 's1' }, inheritedEventCount: 0, eventCount: 7,
      headHash: eventHash(event(6)), writer: 'device-b', updatedAt: 1, segments: [],
    }))
    const report = await f.pusher().pushOnce()
    expect(report.sessions).toEqual([{ id: 's1', status: 'behind' }])
    expect(f.remote.commits).toHaveLength(0)
  })

  it('reports a session whose history differs from the remote at the same seq as diverged', async () => {
    const f = await fixture()
    await f.write('s1', 0, 3)
    f.remote.files.set(manifestPath('s1'), encodeManifest({
      layout: SYNC_LAYOUT_VERSION, sessionFormatVersion: 4, header: { id: 's1' }, inheritedEventCount: 0, eventCount: 2,
      headHash: eventHash({ ...event(1), data: { text: 'other' } }), writer: 'device-b', updatedAt: 1, segments: [],
    }))
    const report = await f.pusher().pushOnce()
    expect(report.sessions).toEqual([{ id: 's1', status: 'diverged' }])
    expect(f.remote.commits).toHaveLength(0)
  })

  it('treats resume markers written by two devices as the same history and uploads what follows', async () => {
    const marker = (time: number) => (seq: number): SessionEvent => (seq === 2
      ? { type: 'session/end-seed', seq: SessionSeq(seq), time, data: {} } : event(seq))
    const a = await fixture()
    await a.write('s1', 0, 3, marker(100))
    await a.pusher('device-a').pushOnce()
    const b = await fixture()
    await b.write('s1', 0, 5, marker(200))
    for (const [path, content] of a.remote.files) b.remote.files.set(path, content)
    const report = await b.pusher('device-b').pushOnce()
    expect(report.sessions).toEqual([{ id: 's1', status: 'pushed', events: 2 }])
    expect(b.manifestOf('s1')).toMatchObject({ eventCount: 5, writer: 'device-b' })
  })

  it('still reports diverged when only one side holds a resume marker, or the remote segment is gone', async () => {
    const marker = (seq: number): SessionEvent => (seq === 2 ? { type: 'session/end-seed', seq: SessionSeq(seq), time: 100, data: {} } : event(seq))
    const a = await fixture()
    await a.write('s1', 0, 3)
    await a.pusher('device-a').pushOnce()
    const b = await fixture()
    await b.write('s1', 0, 4, marker)
    for (const [path, content] of a.remote.files) b.remote.files.set(path, content)
    expect((await b.pusher('device-b').pushOnce()).sessions).toEqual([{ id: 's1', status: 'diverged' }])
    for (const path of [...b.remote.files.keys()].filter(name => name.endsWith('.zst'))) b.remote.files.delete(path)
    expect((await b.pusher('device-b').pushOnce()).sessions).toEqual([{ id: 's1', status: 'diverged' }])
  })

  describe('resume markers at the end of a history', () => {
    const marker = (time: number) => (seq: number): SessionEvent => ({ type: 'session/end-seed', seq: SessionSeq(seq), time, data: {} })
    const withMarkerAt = (at: number, time = 100) => (seq: number): SessionEvent => (seq === at ? marker(time)(seq) : event(seq))

    it('does not upload a tail that holds only resume markers', async () => {
      const f = await fixture()
      await f.write('s1', 0, 3)
      await f.pusher().pushOnce()
      await f.write('s1', 3, 5, marker(100))
      const report = await f.pusher().pushOnce()
      expect(report.sessions).toEqual([{ id: 's1', status: 'unchanged' }])
      expect(f.remote.commits).toHaveLength(1)
    })

    it('replaces a remote tail of markers, shortening the segment that holds it', async () => {
      const a = await fixture()
      await a.write('s1', 0, 4, withMarkerAt(3))
      await a.pusher('device-a').pushOnce()
      const b = await fixture()
      await b.write('s1', 0, 7)
      for (const [path, content] of a.remote.files) b.remote.files.set(path, content)
      const report = await b.pusher('device-b').pushOnce(new AbortController().signal)
      expect(report.sessions).toEqual([{ id: 's1', status: 'pushed', events: 4 }])
      const manifest = b.manifestOf('s1')
      expect(manifest).toMatchObject({ eventCount: 7, writer: 'device-b', headHash: eventHash(event(6)) })
      expect(manifest?.segments.map(({ first, last }) => [first, last])).toEqual([[0, 2], [3, 6]])
    })

    it('replaces a remote tail of markers that sit in their own segments', async () => {
      const a = await fixture({ maxSegmentEvents: 3 })
      await a.write('s1', 0, 5, seq => (seq >= 3 ? marker(100 + seq)(seq) : event(seq)))
      await a.pusher('device-a').pushOnce()
      expect(a.manifestOf('s1')?.segments).toHaveLength(2)
      const b = await fixture()
      await b.write('s1', 0, 6)
      for (const [path, content] of a.remote.files) b.remote.files.set(path, content)
      expect((await b.pusher('device-b').pushOnce()).sessions).toEqual([{ id: 's1', status: 'pushed', events: 3 }])
      expect(b.manifestOf('s1')?.segments.map(({ first, last }) => [first, last])).toEqual([[0, 2], [3, 5]])
    })

    it('reports diverged when the local history differs from the remote before its marker tail', async () => {
      const a = await fixture()
      await a.write('s1', 0, 4, withMarkerAt(3))
      await a.pusher('device-a').pushOnce()
      const b = await fixture()
      await b.write('s1', 0, 6, seq => (seq === 2 ? { ...event(2), data: { text: 'other' } } : event(seq)))
      for (const [path, content] of a.remote.files) b.remote.files.set(path, content)
      expect((await b.pusher('device-b').pushOnce()).sessions).toEqual([{ id: 's1', status: 'diverged' }])
    })

    it('reports diverged when the remote holds nothing but markers', async () => {
      const a = await fixture()
      await a.write('s1', 0, 2, marker(100))
      await a.pusher('device-a').pushOnce()
      const b = await fixture()
      await b.write('s1', 0, 4)
      for (const [path, content] of a.remote.files) b.remote.files.set(path, content)
      expect((await b.pusher('device-b').pushOnce()).sessions).toEqual([{ id: 's1', status: 'diverged' }])
    })
  })

  it('takes over a session another device wrote when this device holds the same history and more', async () => {
    const f = await fixture()
    await f.write('s1', 0, 2)
    await f.pusher('device-b').pushOnce()
    await f.write('s1', 2, 4)
    const report = await f.pusher('device-a').pushOnce()
    expect(report.sessions).toEqual([{ id: 's1', status: 'pushed', events: 2 }])
    expect(f.manifestOf('s1')).toMatchObject({ writer: 'device-a', eventCount: 4 })
  })

  it('fails one session whose remote manifest cannot be read and still pushes the others', async () => {
    const f = await fixture()
    await f.write('s1', 0, 1)
    await f.write('s2', 0, 1)
    f.remote.files.set(manifestPath('s1'), Buffer.from('garbage'))
    const report = await f.pusher().pushOnce()
    const byId = Object.fromEntries(report.sessions.map(outcome => [outcome.id, outcome]))
    expect(byId['s1']).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(byId['s1'])).toContain('not readable')
    expect(byId['s2']).toMatchObject({ status: 'pushed' })
    expect(f.manifestOf('s2')?.eventCount).toBe(1)
  })

  it('starts the pass over after a conflict, and gives up when the remote never settles', async () => {
    const f = await fixture()
    await f.write('s1', 0, 2)
    f.remote.commitFailures.push(FakeRemote.conflict())
    expect((await f.pusher().pushOnce()).events).toBe(2)
    await f.write('s1', 2, 3)
    f.remote.commitFailures.push(FakeRemote.conflict(), FakeRemote.conflict(), FakeRemote.conflict())
    await expect(f.pusher().pushOnce()).rejects.toBeInstanceOf(SyncRemoteConflictError)
  })

  it('rethrows another commit failure and uploads the events on the next pass', async () => {
    const f = await fixture()
    await f.write('s1', 0, 2)
    const pusher = f.pusher()
    f.remote.commitFailures.push(new Error('network down'))
    await expect(pusher.pushOnce()).rejects.toThrow('network down')
    expect((await pusher.pushOnce()).sessions).toEqual([{ id: 's1', status: 'pushed', events: 2 }])
  })

  it('stops with the cancellation instead of recording a failed session', async () => {
    const f = await fixture()
    await f.write('s1', 0, 1)
    const controller = new AbortController()
    f.remote.onList = () => { controller.abort() }
    f.remote.listFailure = new Error('aborted')
    await expect(f.pusher().pushOnce(controller.signal)).rejects.toThrow('aborted')
  })

  it('records an unexpected listing failure for a session as failed and retries it next pass', async () => {
    const f = await fixture()
    await f.write('s1', 0, 1)
    const pusher = f.pusher()
    f.remote.listFailure = new Error('listing failed')
    expect((await pusher.pushOnce(new AbortController().signal)).sessions).toEqual([{ id: 's1', status: 'failed', message: 'listing failed' }])
    f.remote.listFailure = undefined
    expect((await pusher.pushOnce()).sessions).toEqual([{ id: 's1', status: 'pushed', events: 1 }])
  })

  it('reports a failure that is not an Error by its text', async () => {
    const f = await fixture()
    await f.write('s1', 0, 1)
    f.remote.listFailure = 'text failure'
    expect((await f.pusher().pushOnce()).sessions).toEqual([{ id: 's1', status: 'failed', message: 'text failure' }])
  })

  it('fails a session whose remote directory has no manifest instead of writing over its files', async () => {
    const f = await fixture()
    await f.write('s1', 0, 1)
    f.remote.files.set('sessions/s1/seg-000000000-000000000.jsonl.zst', Buffer.from('foreign'))
    const report = await f.pusher().pushOnce()
    expect(JSON.stringify(report.sessions)).toContain('has no manifest')
    expect(f.remote.commits).toHaveLength(0)
  })

  it('encodes session ids that need escaping into one directory', async () => {
    const f = await fixture()
    await f.write('proj/one', 0, 1)
    await f.pusher().pushOnce()
    expect(f.remote.files.has('sessions/proj%2Fone/manifest.json')).toBe(true)
  })
})
