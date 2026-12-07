import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { expect, it, onTestFinished } from 'vitest'
import { loadDeviceId, PLUGIN_NAME } from '../src/device.ts'

async function store() {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-device-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  return ctx.credentials
}

it('creates a device id once and returns the same id afterwards', async () => {
  const credentials = await store()
  const first = await loadDeviceId(credentials)
  expect(first).toMatch(/^[0-9a-f-]{36}$/u)
  expect(await loadDeviceId(credentials)).toBe(first)
})

it('replaces a record that does not hold a device id', async () => {
  const credentials = await store()
  const key = credentialKey(PLUGIN_NAME, 'device-id')
  await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: { nonsense: true } }))
  const id = await loadDeviceId(credentials)
  expect(id).toMatch(/^[0-9a-f-]{36}$/u)
  expect(await loadDeviceId(credentials)).toBe(id)
  await credentials.modifyRecord(key, () => Promise.resolve({ kind: 'api-key', key: 'k' }))
  expect(await loadDeviceId(credentials)).not.toBe(id)
})
