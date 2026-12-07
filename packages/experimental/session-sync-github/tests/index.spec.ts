import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { expect, it, onTestFinished } from 'vitest'
import * as SessionSyncGithub from '../src/index.ts'

it('provides the sign-in service with the documented defaults', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-sync-github-'))
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LocalCredentialProvider, { path: join(root, '.credentials.yaml'), watch: false })
  await ctx.plugin(SessionSyncGithub, SessionSyncGithub.Config({ clientId: 'Iv1.test' }))
  expect(await ctx.sessionSyncGithub.status()).toEqual({ signedIn: false })
})

it('requires a client id and validates the host', () => {
  // @ts-expect-error The test passes the configuration a user would write when forgetting the required field.
  expect(() => SessionSyncGithub.Config({})).toThrow()
  expect(() => SessionSyncGithub.Config({ clientId: 'x', host: 'not a host' })).toThrow()
  expect(() => SessionSyncGithub.Config({ clientId: 'x', repoName: 'bad/name' })).toThrow()
  expect(SessionSyncGithub.Config({ clientId: 'x' })).toEqual({ clientId: 'x', host: 'github.com', scope: 'repo', repoName: 'deepseek-harness-sessions' })
})
