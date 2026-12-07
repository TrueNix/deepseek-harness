/**
 * The remote layout: where each session's manifest and event segments live, the manifest fields, and the segment
 * encoding.
 *
 * ```
 * sessions/<session-directory>/manifest.json
 * sessions/<session-directory>/seg-<first>-<last>.jsonl.zst
 * ```
 *
 * @module @deepseek-ai/dsh-session-sync/layout
 */

import { promisify } from 'node:util'
import { zstdCompress } from 'node:zlib'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import z from 'zod'
import { sha256Hex } from './canonical.ts'

const compress = promisify(zstdCompress)

/** Version of the remote layout and manifest fields; a reader refuses a manifest with another value. */
export const SYNC_LAYOUT_VERSION = 1

/** Directory below the repository root that holds one directory per session. */
export const SESSIONS_ROOT = 'sessions'

/** Digits of a segment file name's sequence numbers, so lexical order equals numeric order. */
const SEQ_DIGITS = 9

/**
 * Encode a session id as one safe directory name: URI-encoded, with a name of only dots escaped.
 * @param id - session id.
 * @returns a directory name that is never `.` or `..` and decodes back to the id.
 */
export function sessionDirectory(id: string): string {
  return encodeURIComponent(id).replace(/^\.+$/u, dots => '%2E'.repeat(dots.length))
}

/**
 * Path of a session's manifest.
 * @param id - session id.
 * @returns repository-relative path.
 */
export function manifestPath(id: string): string {
  return `${SESSIONS_ROOT}/${sessionDirectory(id)}/manifest.json`
}

/**
 * Path of one segment.
 * @param id - session id.
 * @param first - seq of the segment's first event.
 * @param last - seq of the segment's last event.
 * @returns repository-relative path.
 */
export function segmentPath(id: string, first: number, last: number): string {
  const pad = (seq: number): string => String(seq).padStart(SEQ_DIGITS, '0')
  return `${SESSIONS_ROOT}/${sessionDirectory(id)}/seg-${pad(first)}-${pad(last)}.jsonl.zst`
}

const segmentSchema = z.object({
  first: z.number().int().nonnegative(),
  last: z.number().int().nonnegative(),
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
})

/** One segment as the manifest lists it. */
export type ManifestSegment = z.infer<typeof segmentSchema>

const manifestSchema = z.object({
  layout: z.literal(SYNC_LAYOUT_VERSION),
  sessionFormatVersion: z.number().int().nonnegative(),
  header: z.record(z.string(), z.unknown()),
  inheritedEventCount: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  headHash: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
  writer: z.string().min(1),
  updatedAt: z.number().int().nonnegative(),
  segments: z.array(segmentSchema),
})

/** The manifest of one synced session. */
export interface SessionManifest {
  /** Layout version of the manifest. */
  readonly layout: typeof SYNC_LAYOUT_VERSION
  /** Session format version of the events in the segments. */
  readonly sessionFormatVersion: number
  /**
   * The session header as the writing device stored it. A device restoring the session validates these fields with
   * the session store, so the manifest does not interpret them.
   */
  readonly header: Readonly<Record<string, unknown>>
  /** Length of the fork-inherited prefix. */
  readonly inheritedEventCount: number
  /** Number of events the segments hold; the next event to push has this seq. */
  readonly eventCount: number
  /** Canonical hash of the event with seq `eventCount - 1`, or `null` for an empty session. */
  readonly headHash: string | null
  /** Id of the device that pushed last. */
  readonly writer: string
  /** Epoch milliseconds of the last push. */
  readonly updatedAt: number
  /** Segments in seq order, contiguous from 0. */
  readonly segments: readonly ManifestSegment[]
}

/**
 * Serialize a manifest.
 * @param manifest - the manifest.
 * @returns UTF-8 JSON bytes.
 */
export function encodeManifest(manifest: SessionManifest): Uint8Array {
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

/**
 * Parse a manifest read from the remote.
 * @param bytes - the file content.
 * @returns the manifest, or `undefined` when the content is not a manifest of this layout version.
 */
export function decodeManifest(bytes: Uint8Array): SessionManifest | undefined {
  let json: unknown
  try {
    json = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch (error) {
    void error // Content that is not JSON is not a manifest.
    return undefined
  }
  const parsed = manifestSchema.safeParse(json)
  return parsed.success ? parsed.data : undefined
}

/** An encoded segment. */
export interface EncodedSegment {
  /** Zstandard-compressed JSON lines, one event per line. */
  readonly content: Uint8Array
  /** SHA-256 of {@link content}. */
  readonly sha256: string
}

/**
 * Encode events as one segment.
 * @param events - contiguous events in seq order.
 * @returns the compressed content and its hash.
 */
export async function encodeSegment(events: readonly SessionEvent[]): Promise<EncodedSegment> {
  const text = `${events.map(event => JSON.stringify(event)).join('\n')}\n`
  const content = await compress(Buffer.from(text, 'utf8'))
  return { content, sha256: sha256Hex(content) }
}
