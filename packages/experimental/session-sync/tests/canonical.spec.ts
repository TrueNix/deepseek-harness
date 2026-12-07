import { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { canonicalJson, eventHash, sha256Hex } from '../src/canonical.ts'

describe('canonicalJson', () => {
  it('orders object keys at every depth and ignores insertion order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}')
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }))
  })

  it('omits undefined members and writes primitives like JSON', () => {
    expect(canonicalJson({ a: undefined, b: 'x' })).toBe('{"b":"x"}')
    expect([canonicalJson(1), canonicalJson('s'), canonicalJson(true), canonicalJson(null)]).toEqual(['1', '"s"', 'true', 'null'])
  })

  it('compares keys by code unit so the order is the same on every device', () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3 })).toBe('{"B":2,"a":3,"b":1}')
  })
})

describe('hashes', () => {
  it('hashes text and bytes to the same lowercase SHA-256', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(sha256Hex('abc'))
  })

  it('hashes an event independently of its key order', () => {
    const left = { type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } } as const
    const right = { data: { turn: 1 }, time: 2, seq: SessionSeq(1), type: 'turn/start' } as const
    expect(eventHash(left)).toBe(eventHash(right))
    expect(eventHash(left)).not.toBe(eventHash({ ...left, seq: SessionSeq(2) }))
  })
})
