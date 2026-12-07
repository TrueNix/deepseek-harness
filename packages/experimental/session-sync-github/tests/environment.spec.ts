import { afterEach, expect, it, vi } from 'vitest'
import { productionEnvironment } from '../src/environment.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('delegates fetch to the global implementation and reads the system clock', async () => {
  const stub = vi.fn(async () => new Response('ok'))
  vi.stubGlobal('fetch', stub)
  await productionEnvironment.fetch('https://example.test/', { method: 'GET' })
  expect(stub).toHaveBeenCalledWith('https://example.test/', { method: 'GET' })
  vi.useFakeTimers({ now: 42 })
  expect(productionEnvironment.now()).toBe(42)
})

it('sleeps for the requested time', async () => {
  vi.useFakeTimers()
  const done = vi.fn()
  const pending = productionEnvironment.sleep(1000).then(done)
  await vi.advanceTimersByTimeAsync(999)
  expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await pending
  expect(done).toHaveBeenCalled()
})

it('settles with the signal reason when aborted before or during the sleep', async () => {
  vi.useFakeTimers()
  const early = new AbortController()
  early.abort(new Error('early'))
  await expect(productionEnvironment.sleep(1000, early.signal)).rejects.toThrow('early')
  const during = new AbortController()
  const pending = productionEnvironment.sleep(1000, during.signal)
  during.abort(new Error('during'))
  await expect(pending).rejects.toThrow('during')
})

it('removes the abort listener when the sleep finishes normally', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const pending = productionEnvironment.sleep(10, controller.signal)
  await vi.advanceTimersByTimeAsync(10)
  await pending
  controller.abort()
})

it('wraps a reason that is not an Error', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  controller.abort('plain text')
  await expect(productionEnvironment.sleep(1000, controller.signal)).rejects.toThrow('plain text')
})
