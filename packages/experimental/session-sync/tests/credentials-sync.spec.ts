import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  CREDENTIALS_PATH, CredentialsSync, CredentialsSyncError, openBundle, sealBundle,
} from '../src/credentials-sync.ts'
import { FakeRemote } from './fake-remote.ts'

async function device(remote: FakeRemote, name: string): Promise<{ credentials: CredentialProvider; sync: CredentialsSync }> {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-creds-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  return { credentials: ctx.credentials, sync: new CredentialsSync({ credentials: ctx.credentials, remote, deviceId: name, now: () => 7 }) }
}

const deepseek = credentialKey('llm-deepseek', 'default')
const other = credentialKey('llm-other', 'default')
const store = (credentials: CredentialProvider, key: typeof deepseek, value: string) => credentials.modifyRecord(
  key, () => Promise.resolve({ kind: 'api-key', key: value, env: { REGION: 'eu' } }),
)

describe('bundle encryption', () => {
  it('opens only with the passphrase and never shows the keys in the file', async () => {
    const bytes = await sealBundle({ records: [{ key: 'llm-deepseek/default', apiKey: 'sk-secret', env: { A: 'b' } }], refs: [] }, 'correct horse', 'dev', 5)
    expect(Buffer.from(bytes).toString('utf8')).not.toContain('sk-secret')
    expect(await openBundle(bytes, 'correct horse')).toEqual({ records: [{ key: 'llm-deepseek/default', apiKey: 'sk-secret', env: { A: 'b' } }], refs: [] })
    await expect(openBundle(bytes, 'wrong passphrase')).rejects.toMatchObject({ code: 'SYNC_PASSPHRASE_INVALID' })
  })

  it('refuses a file that is not a bundle, uses another version, or demands excessive key derivation', async () => {
    const bytes = await sealBundle({ records: [], refs: [] }, 'correct horse', 'dev', 5)
    const edit = (change: (bundle: Record<string, unknown>) => void): Uint8Array => {
      const bundle = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>
      change(bundle)
      return Buffer.from(JSON.stringify(bundle))
    }
    await expect(openBundle(Buffer.from('nope'), 'x')).rejects.toMatchObject({ code: 'SYNC_CREDENTIALS_UNREADABLE' })
    await expect(openBundle(edit((bundle) => { bundle.version = 2 }), 'x')).rejects.toMatchObject({ code: 'SYNC_CREDENTIALS_UNREADABLE' })
    await expect(openBundle(edit((bundle) => { bundle.kdf = { ...(bundle.kdf as object), N: 2 ** 25 } }), 'x'))
      .rejects.toMatchObject({ code: 'SYNC_CREDENTIALS_UNREADABLE' })
    await expect(openBundle(bytes, 'correct horse')).resolves.toEqual({ records: [], refs: [] })
  })

  it('refuses decrypted content that is not a record list', async () => {
    const { createCipheriv, randomBytes, scryptSync } = await import('node:crypto')
    const salt = randomBytes(16)
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', scryptSync('correct horse', salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 28 }), nonce)
    const ciphertext = Buffer.concat([cipher.update('{"records":5}', 'utf8'), cipher.final()])
    const bytes = Buffer.from(JSON.stringify({
      version: 1, kdf: { name: 'scrypt', N: 2 ** 15, r: 8, p: 1, salt: salt.toString('base64') }, cipher: 'aes-256-gcm',
      nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
      writer: 'd', updatedAt: 1,
    }))
    await expect(openBundle(bytes, 'correct horse')).rejects.toMatchObject({ code: 'SYNC_CREDENTIALS_UNREADABLE' })
  })
})

describe('CredentialsSync', () => {
  it('carries API keys to a new device; the last device to sync decides the shared value of a key both hold', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await store(a.credentials, deepseek, 'sk-from-a')
    await a.sync.setPassphrase('correct horse')
    expect(await a.sync.sync()).toEqual({ applied: 0, uploaded: 1 })
    expect(remote.files.has(CREDENTIALS_PATH)).toBe(true)

    const b = await device(remote, 'device-b')
    await store(b.credentials, other, 'sk-own')
    await store(b.credentials, deepseek, 'sk-local-b')
    await b.sync.setPassphrase('correct horse')
    expect(await b.sync.sync()).toEqual({ applied: 0, uploaded: 2 })
    expect(await b.credentials.readRecord(deepseek)).toMatchObject({ key: 'sk-local-b' })

    const c = await device(remote, 'device-c')
    await c.sync.setPassphrase('correct horse')
    expect(await c.sync.sync()).toEqual({ applied: 2, uploaded: 0 })
    expect(await c.credentials.readRecord(deepseek)).toMatchObject({ kind: 'api-key', key: 'sk-local-b', env: { REGION: 'eu' } })
    expect(await c.credentials.readRecord(other)).toMatchObject({ key: 'sk-own' })
  })

  it('uploads nothing when the bundle already matches, and ignores grants', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await store(a.credentials, deepseek, 'sk-a')
    await a.credentials.modifyRecord(credentialKey('some-plugin', 'token'), () => Promise.resolve({ kind: 'grant', payload: { t: 1 } }))
    await a.sync.setPassphrase('correct horse')
    await a.sync.sync()
    const commits = remote.commits.length
    expect(await a.sync.sync()).toEqual({ applied: 0, uploaded: 0 })
    expect(remote.commits).toHaveLength(commits)
    expect(Buffer.from(remote.files.get(CREDENTIALS_PATH) as Uint8Array).toString('utf8')).not.toContain('some-plugin')
  })

  it('requires a passphrase, rejects a short one, and leaves the bundle alone under a wrong one', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    expect(await a.sync.status()).toEqual({ passphraseSet: false })
    await expect(a.sync.sync()).rejects.toMatchObject({ code: 'SYNC_PASSPHRASE_REQUIRED' })
    await expect(a.sync.setPassphrase('short')).rejects.toBeInstanceOf(CredentialsSyncError)
    await a.credentials.modifyRecord(credentialKey('session-sync', 'passphrase'), () => Promise.resolve({ kind: 'grant', payload: { passphrase: '' } }))
    expect(await a.sync.status()).toEqual({ passphraseSet: false })
    await store(a.credentials, deepseek, 'sk-a')
    await a.sync.setPassphrase('correct horse')
    expect(await a.sync.status()).toEqual({ passphraseSet: true })
    await a.sync.sync()
    const before = remote.files.get(CREDENTIALS_PATH)

    const b = await device(remote, 'device-b')
    await expect(b.sync.setPassphrase('another passphrase')).rejects.toMatchObject({ code: 'SYNC_PASSPHRASE_INVALID' })
    expect(await b.sync.status()).toEqual({ passphraseSet: false })
    await a.sync.clearPassphrase()
    expect(await a.sync.status()).toEqual({ passphraseSet: false })
    expect(remote.files.get(CREDENTIALS_PATH)).toBe(before)
  })

  it('refuses a bundle holding an invalid key and keeps a key that appeared during the sync', async () => {
    const remote = new FakeRemote()
    remote.files.set(CREDENTIALS_PATH, await sealBundle({ records: [{ key: 'Bad Key', apiKey: 'x' }], refs: [] }, 'correct horse', 'dev', 1))
    const a = await device(remote, 'device-a')
    await a.sync.setPassphrase('correct horse')
    await expect(a.sync.sync()).rejects.toMatchObject({ code: 'SYNC_CREDENTIALS_UNREADABLE' })

    const racing = new FakeRemote()
    racing.files.set(CREDENTIALS_PATH, await sealBundle({ records: [{ key: 'llm-deepseek/default', apiKey: 'sk-bundle' }], refs: [] }, 'correct horse', 'dev', 1))
    const b = await device(racing, 'device-b')
    await b.sync.setPassphrase('correct horse')
    const ghost = credentialKey('llm-ghost', 'default')
    const wrapped = Object.create(b.credentials, {
      listRecords: {
        value: async () => {
          const listed = await b.credentials.listRecords()
          // A record that vanishes after listing, and one that appears after listing.
          await store(b.credentials, deepseek, 'sk-appeared')
          return [...listed, { key: ghost, kind: 'api-key' as const }]
        },
      },
    }) as CredentialProvider
    const sync = new CredentialsSync({ credentials: wrapped, remote: racing, deviceId: 'device-b', now: () => 7 })
    expect(await sync.sync()).toEqual({ applied: 0, uploaded: 0 })
    expect(await b.credentials.readRecord(deepseek)).toMatchObject({ key: 'sk-appeared' })
  })

  it('syncs keys that have only a value or only environment values', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.credentials.modifyRecord(deepseek, () => Promise.resolve({ kind: 'api-key', key: 'sk-only' }))
    await a.credentials.modifyRecord(other, () => Promise.resolve({ kind: 'api-key', env: { AWS_PROFILE: 'p' } }))
    await a.credentials.modifyRecord(credentialKey('llm-empty', 'default'), () => Promise.resolve({ kind: 'api-key' }))
    await a.sync.setPassphrase('correct horse')
    await a.sync.sync()
    const b = await device(remote, 'device-b')
    await b.sync.setPassphrase('correct horse')
    expect(await b.sync.sync()).toEqual({ applied: 3, uploaded: 0 })
    expect(await b.credentials.readRecord(deepseek)).toEqual({ kind: 'api-key', key: 'sk-only' })
    expect(await b.credentials.readRecord(other)).toEqual({ kind: 'api-key', env: { AWS_PROFILE: 'p' } })
  })
  it('carries stored references, such as a custom provider key, and never overwrites a local one', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.credentials.set(credentialRef('ACME_API_KEY'), 'sk-acme')
    await a.credentials.set(credentialRef('SHARED_KEY'), 'sk-from-a')
    await a.sync.setPassphrase('correct horse')
    expect(await a.sync.sync()).toEqual({ applied: 0, uploaded: 2 })
    expect(Buffer.from(remote.files.get(CREDENTIALS_PATH) as Uint8Array).toString('utf8')).not.toContain('sk-acme')

    const b = await device(remote, 'device-b')
    await b.credentials.set(credentialRef('SHARED_KEY'), 'sk-own')
    await b.sync.setPassphrase('correct horse')
    expect(await b.sync.sync()).toEqual({ applied: 1, uploaded: 2 })
    expect((await b.credentials.resolve(credentialRef('ACME_API_KEY')))?.value).toBe('sk-acme')
    expect((await b.credentials.resolve(credentialRef('SHARED_KEY')))?.value).toBe('sk-own')
  })

  it('refuses a bundle holding an invalid reference name and keeps a reference that appeared during the sync', async () => {
    const remote = new FakeRemote()
    remote.files.set(CREDENTIALS_PATH, await sealBundle({ records: [], refs: [{ name: 'bad name', value: 'x' }] }, 'correct horse', 'dev', 1))
    const a = await device(remote, 'device-a')
    await a.sync.setPassphrase('correct horse')
    await expect(a.sync.sync()).rejects.toMatchObject({ code: 'SYNC_CREDENTIALS_UNREADABLE' })

    const racing = new FakeRemote()
    racing.files.set(CREDENTIALS_PATH, await sealBundle({ records: [], refs: [{ name: 'ACME_API_KEY', value: 'sk-bundle' }] }, 'correct horse', 'dev', 1))
    const b = await device(racing, 'device-b')
    await b.sync.setPassphrase('correct horse')
    const listed = b.credentials.listRefs.bind(b.credentials)
    let calls = 0
    const wrapped = Object.create(b.credentials, {
      listRefs: {
        value: async () => {
          calls += 1
          // Empty on the first listing, then a key appears before the bundle's copy is stored.
          if (calls === 1) return []
          if (calls === 2) await b.credentials.set(credentialRef('ACME_API_KEY'), 'sk-appeared')
          return listed()
        },
      },
    }) as CredentialProvider
    const sync = new CredentialsSync({ credentials: wrapped, remote: racing, deviceId: 'device-b', now: () => 7 })
    await sync.sync()
    expect((await b.credentials.resolve(credentialRef('ACME_API_KEY')))?.value).toBe('sk-appeared')
  })
  it('skips a listed reference that no longer resolves', async () => {
    const remote = new FakeRemote()
    const a = await device(remote, 'device-a')
    await a.credentials.set(credentialRef('GONE_KEY'), 'sk-gone')
    await a.sync.setPassphrase('correct horse')
    const wrapped = Object.create(a.credentials, { resolve: { value: () => Promise.resolve(undefined) } }) as CredentialProvider
    const sync = new CredentialsSync({ credentials: wrapped, remote, deviceId: 'device-a', now: () => 7 })
    expect(await sync.sync()).toEqual({ applied: 0, uploaded: 0 })
  })
})
