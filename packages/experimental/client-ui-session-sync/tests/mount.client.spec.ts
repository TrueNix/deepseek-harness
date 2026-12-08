/** The optional namespace and its bundle card follow Client plugin disposal, and every verb reaches the mounted Remote. */
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionSyncView } from '@deepseek-ai/dsh-session-sync-remote/types'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, vi } from 'vitest'
import { SessionSyncSettings, type SessionSyncSettingsInjected } from '../src/client/SessionSyncSettings.tsx'
import { inject, mountSessionSync } from '../src/client/mount.ts'
import { apply as hostApply } from '../src/index.ts'

const REMOTE: TypertRemoteContribution = { package: '@deepseek-ai/dsh-session-sync-remote', descriptors: [] }
const VIEW: SessionSyncView = { signedIn: false, deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false }

vi.mock('../src/client/status.ts', () => ({
  observeView: () => ({ state: createSnapshotStore<SessionSyncView | undefined>(VIEW), dispose: async () => {} }),
}))

type Result<T> = { ok: true; value: T } | { ok: false; error: Error }

async function fixture(fail = false) {
  const ctx = new Context(), unmount = vi.fn(async () => {})
  class Remote extends Service {
    constructor() { super(ctx, 'remote') }
    async $mount(contribution: TypertRemoteContribution) {
      expect(contribution).toBe(REMOTE)
      return unmount
    }
  }
  new Remote()
  const ok = async (): Promise<Result<undefined>> => ({ ok: true, value: undefined })
  const calls = {
    beginLogin: vi.fn(ok), cancelLogin: vi.fn(ok), logout: vi.fn(ok), syncNow: vi.fn(ok), setAutoSync: vi.fn(ok),
    setPassphrase: vi.fn(ok), clearPassphrase: vi.fn(ok),
    preview: vi.fn(async (): Promise<Result<unknown>> => ({ ok: true, value: { events: 4, bytes: 9, commits: 1, sessions: 2 } })),
  }
  ctx.provide('remote.sessionSync', calls)
  ctx.provide('locale', new LocaleRuntime(ctx))
  await ctx.plugin(SlotRegistry)
  ctx.slots.register({ name: 'root', children: { 'plugins.bundle.config': { kind: 'keyed', scope: 'root' } } } as never, () => null)
  if (fail) vi.spyOn(ctx.slots, 'inject').mockImplementationOnce(() => { throw new Error('slot failed') })
  const injected = () => {
    const entry = ctx.slots.entries('plugins.bundle.config').find(candidate => candidate.component === SessionSyncSettings)
    const value = entry?.inject?.()
    assert(value !== undefined)
    return value as Partial<SessionSyncSettingsInjected> as SessionSyncSettingsInjected
  }
  return { ctx, unmount, calls, injected }
}

it('registers the card under the bundle key and forwards every verb to the mounted Remote', async () => {
  hostApply()
  const b = await fixture()
  try {
    await b.ctx.plugin({ inject: [...inject], apply: ctx => mountSessionSync(ctx, REMOTE) })
    expect(b.ctx.slots.entries('plugins.bundle.config').find(entry => entry.component === SessionSyncSettings))
      .toMatchObject({ options: { key: '@deepseek-ai/dsh-session-sync-bundle' }, locale: 'session-sync' })
    const settings = b.injected()
    // Every rendering of the card receives the same verbs.
    expect(b.injected()).toBe(settings)
    expect(settings.hooks.sessionSync.getSnapshot()).toEqual(VIEW)
    await settings.beginLogin()
    await settings.cancelLogin()
    await settings.logout()
    await settings.syncNow()
    await settings.setAutoSync(true)
    await settings.setPassphrase('correct horse')
    await settings.clearPassphrase()
    expect(await settings.preview()).toEqual({ events: 4, bytes: 9, commits: 1, sessions: 2 })
    for (const call of [b.calls.beginLogin, b.calls.cancelLogin, b.calls.logout, b.calls.syncNow, b.calls.preview]) {
      expect(call).toHaveBeenCalledOnce()
    }
    expect(b.calls.setAutoSync).toHaveBeenCalledExactlyOnceWith(true)
    expect(b.calls.setPassphrase).toHaveBeenCalledExactlyOnceWith('correct horse')
    expect(b.calls.clearPassphrase).toHaveBeenCalledOnce()
  } finally {
    await b.ctx.fiber.dispose()
  }
})

it('throws the Remote refusal so the card can report it', async () => {
  const b = await fixture()
  try {
    await b.ctx.plugin({ inject: [...inject], apply: ctx => mountSessionSync(ctx, REMOTE) })
    const refused = new Error('preview-required')
    b.calls.setAutoSync.mockResolvedValueOnce({ ok: false, error: refused })
    await expect(b.injected().setAutoSync(true)).rejects.toBe(refused)
  } finally {
    await b.ctx.fiber.dispose()
  }
})

it('withdraws the Remote and the card on disposal', async () => {
  const b = await fixture()
  try {
    const fiber = b.ctx.plugin({ inject: [...inject], apply: ctx => mountSessionSync(ctx, REMOTE) })
    await fiber
    await fiber.dispose()
    expect(b.unmount).toHaveBeenCalledOnce()
    expect(b.ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
  } finally {
    await b.ctx.fiber.dispose()
  }
})

it('withdraws the Remote when its UI cannot register', async () => {
  const b = await fixture(true)
  try {
    await expect(b.ctx.plugin({ inject: [...inject], apply: ctx => mountSessionSync(ctx, REMOTE) })).rejects.toThrow('slot failed')
    expect(b.unmount).toHaveBeenCalledOnce()
  } finally {
    await b.ctx.fiber.dispose()
  }
})
