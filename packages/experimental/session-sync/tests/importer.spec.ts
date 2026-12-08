import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-command-feedback'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import * as SqliteSessionPersistence from '@deepseek-ai/dsh-session-persistence-sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { createSessionImporter } from '../src/importer.ts'
import type { ImportServices } from '../src/importer.ts'

const id = brandString<SessionId>('s1')
const header: SessionHeader = { version: 4, id, createdAt: 1, isSeeded: false }
const event = (seq: number) => ({ type: 'feedback/record', seq: SessionSeq(seq), time: seq + 1, data: { text: `remark ${seq}` } }) as const

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-importer-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(SqliteSessionPersistence, { root, compression: 'none' })
  return ctx.sessionPersistence
}

it('creates a session through the session services and releases the agent', async () => {
  const persistence = await setup()
  const calls: string[] = []
  const services: ImportServices<{ events: number }> = {
    sessionData: { create: (_header, options) => { calls.push(`data ${options.seed.length}`); return Promise.resolve({ events: options.seed.length }) } },
    agents: {
      createFromData: (data) => {
        calls.push(`agent ${data.events}`)
        return Promise.resolve({ dispose: () => { calls.push('dispose'); return Promise.resolve() } })
      },
    },
  }
  const importer = createSessionImporter({ persistence, services: () => services, signal: new AbortController().signal })
  await importer.create(header, [event(0), event(1)])
  expect(calls).toEqual(['data 2', 'agent 2', 'dispose'])
})

it('refuses to create a session when the application has no session services', async () => {
  const persistence = await setup()
  const importer = createSessionImporter({ persistence, services: () => undefined, signal: new AbortController().signal })
  await expect(importer.create(header, [])).rejects.toMatchObject({ code: 'SYNC_IMPORT_UNAVAILABLE' })
})

it('appends to an existing session, reports one another process owns, and rethrows other failures', async () => {
  const persistence = await setup()
  const created = await persistence.create(header)
  await created.append([event(0)])
  await created.close()
  const importer = createSessionImporter({ persistence, services: () => undefined, signal: new AbortController().signal })
  expect(await importer.append(id, [event(1)])).toBe(true)
  const read = await persistence.open(id, 'read')
  expect((await read.read(0)).events).toHaveLength(2)
  await read.close()
  const owner = await persistence.open(id, 'write')
  expect(await importer.append(id, [event(2)])).toBe(false)
  await owner.close()
  await expect(importer.append(brandString<SessionId>('missing'), [event(0)])).rejects.toThrow()
})
