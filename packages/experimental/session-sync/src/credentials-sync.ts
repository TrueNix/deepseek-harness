/**
 * The encrypted credentials bundle: API keys travel between devices as one file encrypted with a passphrase the user
 * chooses, so the private repository alone never reveals them. Only `api-key` records are synced; grants such as the
 * GitHub token belong to one device and stay there.
 *
 * @module @deepseek-ai/dsh-session-sync/credentials-sync
 */

import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import type { CredentialKey, CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { canonicalJson } from './canonical.ts'
import z from 'zod'
import type { SyncRemote } from './remote.ts'

const deriveKey = promisify(scrypt) as (
  password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

/** Repository-relative path of the bundle. */
export const CREDENTIALS_PATH = 'credentials/bundle.json'

/** Version of the bundle file layout; a reader refuses another value. */
export const BUNDLE_VERSION = 1

/** Scrypt cost written into new bundles: 32 MiB of memory. */
const KDF = { N: 2 ** 15, r: 8, p: 1 } as const

/** Largest scrypt cost a reader derives, so a hostile bundle cannot demand unbounded memory or time. */
const MAX_KDF = { N: 2 ** 17, r: 8, p: 4 } as const

const MAX_MEMORY = 256 * 1024 * 1024

const PASSPHRASE_KEY = credentialKey('session-sync', 'passphrase')

const bundleSchema = z.object({
  version: z.literal(BUNDLE_VERSION),
  kdf: z.object({
    name: z.literal('scrypt'),
    N: z.number().int().min(2 ** 10).max(MAX_KDF.N),
    r: z.number().int().min(1).max(MAX_KDF.r),
    p: z.number().int().min(1).max(MAX_KDF.p),
    salt: z.string().min(1),
  }),
  cipher: z.literal('aes-256-gcm'),
  nonce: z.string().min(1),
  tag: z.string().min(1),
  ciphertext: z.string(),
  writer: z.string().min(1),
  updatedAt: z.number().int().nonnegative(),
})

type Bundle = z.infer<typeof bundleSchema>

const payloadSchema = z.object({
  records: z.array(z.object({
    key: z.string().min(1),
    apiKey: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })),
})

/** Failure codes of {@link CredentialsSyncError}. */
export type CredentialsSyncErrorCode =
  | 'SYNC_PASSPHRASE_REQUIRED'
  | 'SYNC_PASSPHRASE_INVALID'
  | 'SYNC_CREDENTIALS_UNREADABLE'

/** A credentials sync step that failed; route on `code`. */
export class CredentialsSyncError extends HarnessError {}

function failure(message: string, code: CredentialsSyncErrorCode, cause?: unknown): CredentialsSyncError {
  return new CredentialsSyncError(message, code, cause === undefined ? undefined : { cause })
}

/** One record as it travels. */
export interface BundleRecord {
  /** Credential key, `<scope>/<id>`. */
  readonly key: string
  /** The record's API key, when it has one. */
  readonly apiKey?: string
  /** The record's provider environment values. */
  readonly env?: Readonly<Record<string, string>>
}

/** What one credentials sync did. */
export interface CredentialsReport {
  /** Records stored locally that were missing here. */
  readonly applied: number
  /** Records in the uploaded bundle. */
  readonly uploaded: number
}

/** The state shown to the user. */
export interface CredentialsStatus {
  /** Whether this device holds the passphrase. */
  readonly passphraseSet: boolean
}

/**
 * Encrypt records into a bundle file.
 * @param records - the records to protect.
 * @param passphrase - the user's passphrase.
 * @param writer - id of the writing device.
 * @param updatedAt - epoch milliseconds.
 * @returns the bundle file content.
 */
export async function sealBundle(
  records: readonly BundleRecord[], passphrase: string, writer: string, updatedAt: number,
): Promise<Uint8Array> {
  const salt = randomBytes(16)
  const nonce = randomBytes(12)
  const key = await deriveKey(passphrase, salt, 32, { ...KDF, maxmem: MAX_MEMORY })
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const payload = JSON.stringify({
    records: records.map(record => ({ key: record.key, apiKey: record.apiKey, env: record.env })),
  })
  const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
  const bundle: Bundle = {
    version: BUNDLE_VERSION,
    kdf: { name: 'scrypt', ...KDF, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm',
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    writer,
    updatedAt,
  }
  return Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, 'utf8')
}

/**
 * Decrypt a bundle file.
 * @param bytes - the file content.
 * @param passphrase - the user's passphrase.
 * @returns the records.
 * @throws CredentialsSyncError `SYNC_CREDENTIALS_UNREADABLE` when the file is not a bundle of this version, and
 *   `SYNC_PASSPHRASE_INVALID` when the passphrase does not decrypt it.
 */
export async function openBundle(bytes: Uint8Array, passphrase: string): Promise<BundleRecord[]> {
  let parsed: ReturnType<typeof bundleSchema.safeParse>
  try {
    parsed = bundleSchema.safeParse(JSON.parse(Buffer.from(bytes).toString('utf8')))
  } catch (error) {
    throw failure('The credentials bundle is not readable.', 'SYNC_CREDENTIALS_UNREADABLE', error)
  }
  if (!parsed.success) throw failure('The credentials bundle is not readable by this version.', 'SYNC_CREDENTIALS_UNREADABLE')
  const bundle = parsed.data
  const key = await deriveKey(passphrase, Buffer.from(bundle.kdf.salt, 'base64'), 32, {
    N: bundle.kdf.N, r: bundle.kdf.r, p: bundle.kdf.p, maxmem: MAX_MEMORY,
  })
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(bundle.nonce, 'base64'))
  decipher.setAuthTag(Buffer.from(bundle.tag, 'base64'))
  let plain: string
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(bundle.ciphertext, 'base64')), decipher.final()]).toString('utf8')
  } catch (error) {
    throw failure('The passphrase does not open the credentials bundle.', 'SYNC_PASSPHRASE_INVALID', error)
  }
  const payload = payloadSchema.safeParse(JSON.parse(plain))
  if (!payload.success) throw failure('The credentials bundle content is not readable.', 'SYNC_CREDENTIALS_UNREADABLE')
  return payload.data.records.map(record => ({
    key: record.key,
    ...(record.apiKey === undefined ? {} : { apiKey: record.apiKey }),
    ...(record.env === undefined ? {} : { env: record.env }),
  }))
}

/** Shortest passphrase accepted; the bundle's only protection is this passphrase and the scrypt cost. */
export const MIN_PASSPHRASE_LENGTH = 8

/** The dependencies of {@link CredentialsSync}. */
export interface CredentialsSyncOptions {
  /** Local credential records. */
  readonly credentials: CredentialProvider
  /** Where the bundle is stored. */
  readonly remote: SyncRemote
  /** This device's id, written into the bundle. */
  readonly deviceId: string
  /** Clock. */
  readonly now: () => number
}

/** Moves API keys between this device and the encrypted bundle on the remote. */
export class CredentialsSync {
  constructor(private readonly options: CredentialsSyncOptions) {}

  /**
   * Report whether this device holds the passphrase.
   * @returns the passphrase state.
   */
  async status(): Promise<CredentialsStatus> {
    return { passphraseSet: await this.storedPassphrase() !== undefined }
  }

  /**
   * Store the passphrase on this device, after checking it opens the bundle when one exists.
   * @param passphrase - the user's passphrase; the first device to set one chooses it for all devices.
   * @param signal - cancellation.
   * @throws CredentialsSyncError `SYNC_PASSPHRASE_REQUIRED` for a passphrase that is too short and
   *   `SYNC_PASSPHRASE_INVALID` when it does not open the existing bundle.
   */
  async setPassphrase(passphrase: string, signal?: AbortSignal): Promise<void> {
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw failure(`Use a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters.`, 'SYNC_PASSPHRASE_REQUIRED')
    }
    const existing = await this.options.remote.read(CREDENTIALS_PATH, signal)
    if (existing !== undefined) await openBundle(existing, passphrase)
    await this.options.credentials.modifyRecord(PASSPHRASE_KEY, () => Promise.resolve({ kind: 'grant', payload: { passphrase } }))
  }

  /** Remove the passphrase from this device; the bundle on the remote is untouched. */
  async clearPassphrase(): Promise<void> {
    await this.options.credentials.deleteRecord(PASSPHRASE_KEY)
  }

  /**
   * Bring this device and the bundle level: store keys the bundle has and this device lacks, then upload the union when
   * it differs from the bundle. Existing local keys are never overwritten and deletions are not propagated.
   * @param signal - cancellation.
   * @returns what changed.
   * @throws CredentialsSyncError `SYNC_PASSPHRASE_REQUIRED` while no passphrase is stored, `SYNC_PASSPHRASE_INVALID` when
   *   it does not open the bundle (the bundle is then left untouched), and `SYNC_CREDENTIALS_UNREADABLE`.
   */
  async sync(signal?: AbortSignal): Promise<CredentialsReport> {
    const passphrase = await this.storedPassphrase()
    if (passphrase === undefined) throw failure('Set a passphrase before syncing API keys.', 'SYNC_PASSPHRASE_REQUIRED')
    const { credentials, remote, deviceId, now } = this.options
    const existing = await remote.read(CREDENTIALS_PATH, signal)
    const remoteRecords = existing === undefined ? [] : await openBundle(existing, passphrase)
    const local = new Map((await this.localRecords()).map(record => [record.key, record]))
    let applied = 0
    for (const record of remoteRecords) {
      if (local.has(record.key)) continue
      const stored = await credentials.modifyRecord(
        credentialKeyOf(record.key), current => Promise.resolve(current === undefined ? toApiKeyRecord(record) : undefined),
      )
      // A record that appeared meanwhile wins over the bundle's copy.
      if (stored !== undefined && stored.kind === 'api-key' && stored.key === record.apiKey) applied += 1
      local.set(record.key, record)
    }
    const union = byKey([...local.values()])
    const same = existing !== undefined && fingerprint(union) === fingerprint(remoteRecords)
    if (!same) {
      await remote.commit([{ path: CREDENTIALS_PATH, content: await sealBundle(union, passphrase, deviceId, now()) }],
        `Update synced API keys from ${deviceId}`, signal)
    }
    return { applied, uploaded: same ? 0 : union.length }
  }

  private async storedPassphrase(): Promise<string | undefined> {
    const record = await this.options.credentials.readRecord(PASSPHRASE_KEY)
    if (record?.kind !== 'grant') return undefined
    const parsed = z.object({ passphrase: z.string().min(1) }).safeParse(record.payload)
    return parsed.success ? parsed.data.passphrase : undefined
  }

  private async localRecords(): Promise<BundleRecord[]> {
    const { credentials } = this.options
    const records: BundleRecord[] = []
    for (const entry of await credentials.listRecords()) {
      if (entry.kind !== 'api-key') continue
      const record = await credentials.readRecord(entry.key)
      if (record?.kind !== 'api-key') continue
      records.push({
        key: entry.key,
        ...(record.key === undefined ? {} : { apiKey: record.key }),
        ...(record.env === undefined ? {} : { env: record.env }),
      })
    }
    return records
  }
}

function credentialKeyOf(key: string): CredentialKey {
  const slash = key.indexOf('/')
  try {
    return credentialKey(key.slice(0, slash), key.slice(slash + 1))
  } catch (error) {
    throw failure('The credentials bundle holds a record with an invalid key.', 'SYNC_CREDENTIALS_UNREADABLE', error)
  }
}

function toApiKeyRecord(record: BundleRecord): { kind: 'api-key'; key?: string; env?: Readonly<Record<string, string>> } {
  return {
    kind: 'api-key',
    ...(record.apiKey === undefined ? {} : { key: record.apiKey }),
    ...(record.env === undefined ? {} : { env: record.env }),
  }
}

function fingerprint(records: readonly BundleRecord[]): string {
  return canonicalJson(byKey(records))
}

function byKey(records: readonly BundleRecord[]): BundleRecord[] {
  return [...records].sort((left, right) => Number(left.key > right.key) - Number(left.key < right.key))
}
