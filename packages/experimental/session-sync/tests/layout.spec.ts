import { zstdDecompressSync } from 'node:zlib'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../src/canonical.ts'
import {
  decodeManifest, encodeManifest, encodeSegment, manifestPath, segmentPath, sessionDirectory, SYNC_LAYOUT_VERSION,
} from '../src/layout.ts'
import type { SessionManifest } from '../src/layout.ts'

const manifest: SessionManifest = {
  layout: SYNC_LAYOUT_VERSION,
  sessionFormatVersion: 4,
  header: { id: 's1', version: 4 },
  inheritedEventCount: 0,
  eventCount: 2,
  headHash: 'a'.repeat(64),
  writer: 'device-1',
  updatedAt: 5,
  segments: [{ first: 0, last: 1, path: 'sessions/s1/seg-000000000-000000001.jsonl.zst', bytes: 10, sha256: 'b'.repeat(64) }],
}

describe('paths', () => {
  it('encodes a session id as one safe directory name', () => {
    expect(sessionDirectory('proj/one two')).toBe('proj%2Fone%20two')
    expect(sessionDirectory('..')).toBe('%2E%2E')
    expect(sessionDirectory('.')).toBe('%2E')
    expect(decodeURIComponent(sessionDirectory('..'))).toBe('..')
    expect(sessionDirectory('a.b')).toBe('a.b')
  })

  it('names the manifest and zero-padded segments below the session directory', () => {
    expect(manifestPath('a/b')).toBe('sessions/a%2Fb/manifest.json')
    expect(segmentPath('s1', 0, 1999)).toBe('sessions/s1/seg-000000000-000001999.jsonl.zst')
  })
})

describe('manifest', () => {
  it('round-trips through its file form', () => {
    expect(decodeManifest(encodeManifest(manifest))).toEqual(manifest)
    expect(encodeManifest(manifest).at(-1)).toBe(0x0a)
  })

  it('accepts an empty session with no head hash', () => {
    const empty = { ...manifest, eventCount: 0, headHash: null, segments: [] }
    expect(decodeManifest(encodeManifest(empty))).toEqual(empty)
  })

  it('reads content that is not a manifest of this layout as absent', () => {
    expect(decodeManifest(Buffer.from('not json'))).toBeUndefined()
    expect(decodeManifest(Buffer.from('{}'))).toBeUndefined()
    expect(decodeManifest(Buffer.from(JSON.stringify({ ...manifest, layout: 2 })))).toBeUndefined()
    expect(decodeManifest(Buffer.from(JSON.stringify({ ...manifest, headHash: 'xyz' })))).toBeUndefined()
  })
})

describe('encodeSegment', () => {
  it('compresses one JSON line per event and reports the hash of the compressed bytes', async () => {
    const events = [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } } as const,
      { type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 2 } } as const,
    ]
    const { content, sha256 } = await encodeSegment(events)
    expect(sha256).toBe(sha256Hex(content))
    const lines = zstdDecompressSync(content).toString('utf8').split('\n')
    expect(lines.pop()).toBe('')
    expect(lines.map(line => JSON.parse(line) as unknown)).toEqual(events)
  })
})
