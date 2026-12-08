/** Every card shares one subscription to the Host's session sync view, including reconnect and terminal failure. */
import { Context } from '@deepseek-ai/cordis'
import type { RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionSyncView } from '@deepseek-ai/dsh-session-sync-remote/types'
import { expect, it, onTestFinished, vi } from 'vitest'
import { observeView } from '../src/client/status.ts'

const SIGNED_IN: SessionSyncView = { signedIn: true, account: { login: 'octo' }, deviceId: 'device-1', running: false, autoSync: false, passphraseSet: false }

function fixture(failure?: Error) {
  const abort = new AbortController(), release = Promise.withResolvers<undefined>(), accept = vi.fn()
  let options!: RemoteStreamOptions<SessionSyncView>
  const follow = vi.fn()
  const stream = {
    signal: abort.signal,
    async* [Symbol.asyncIterator]() {
      yield { value: SIGNED_IN, accept }
      await release.promise
      if (failure !== undefined) throw failure
    },
    dispose: async () => { abort.abort(); release.resolve(undefined) },
  }
  // Only the Gateway-owned transport is replaced; the mirror's publication remains real.
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  ctx.provide('remote', { sessionSync: { follow }, $stream: (value: typeof options) => { options = value; return stream } })
  const mirror = observeView(ctx)
  return { mirror, options, follow, accept, release }
}

it('starts empty, mirrors the Host view, and falls back while the carrier is down', async () => {
  const b = fixture()
  expect(b.mirror.state.getSnapshot()).toBeUndefined()
  await vi.waitFor(() => { expect(b.mirror.state.getSnapshot()).toEqual(SIGNED_IN) })
  expect(b.accept).toHaveBeenCalledOnce()
  const signal = new AbortController().signal
  b.options.open(signal)
  expect(b.follow).toHaveBeenCalledWith(signal)
  expect(b.options.ended(true)).toBeInstanceOf(RemoteStreamCarrierError)
  b.options.carrierFailed?.(new RemoteStreamCarrierError('connection lost'))
  expect(b.mirror.state.getSnapshot()).toBeUndefined()
  await b.mirror.dispose()
})

it('reports a terminal stream failure as no view', async () => {
  const b = fixture(new Error('invalid snapshot'))
  await vi.waitFor(() => { expect(b.mirror.state.getSnapshot()).toEqual(SIGNED_IN) })
  b.release.resolve(undefined)
  await vi.waitFor(() => { expect(b.mirror.state.getSnapshot()).toBeUndefined() })
  await b.mirror.dispose()
})
