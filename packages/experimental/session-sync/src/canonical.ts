/**
 * Canonical JSON text and event hashes, so two devices that hold the same logical event compute the same hash even when
 * their storage backends order object keys differently.
 *
 * @module @deepseek-ai/dsh-session-sync/canonical
 */

import { createHash } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/**
 * Serialize a lossless-JSON value with object keys in code-unit order.
 * @param value - null, boolean, number, string, array, or object of those; `undefined` object members are omitted.
 * @returns JSON text that depends only on the value, not on key insertion order.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`)
    return `{${members.join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Hash text with SHA-256.
 * @param data - text or bytes to hash.
 * @returns lowercase hexadecimal digest.
 */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Hash one session event in canonical form.
 * @param event - the logical event.
 * @returns lowercase hexadecimal SHA-256 of its canonical JSON.
 */
export function eventHash(event: SessionEvent): string {
  return sha256Hex(canonicalJson(event))
}

/**
 * Whether a session event is the resume marker a device appends each time it restores a session.
 * @param event - the logical event.
 * @returns true for `session/end-seed` without fork-inheritance data.
 */
export function isResumeMarker(event: SessionEvent): boolean {
  return event.type === 'session/end-seed' && event.data.inherited !== true
}

/**
 * Whether two events at the same position count as one history entry. Resume markers carry only a restore time,
 * so two devices that each restored the session hold different markers where no content differs.
 * @param a - one device's event.
 * @param b - the other device's event.
 * @returns true when the canonical hashes match or both events are resume markers.
 */
export function equivalentEvents(a: SessionEvent, b: SessionEvent): boolean {
  return eventHash(a) === eventHash(b) || (isResumeMarker(a) && isResumeMarker(b))
}
