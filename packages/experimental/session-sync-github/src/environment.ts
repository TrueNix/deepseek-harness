/**
 * The production network and clock of the device flow.
 *
 * @module @deepseek-ai/dsh-session-sync-github/environment
 */

import type { DeviceFlowEnvironment } from './device-flow.ts'

/**
 * Normalize an abort reason to an `Error`.
 * @param reason - `AbortSignal.reason`.
 * @returns the reason when it is an `Error`, otherwise an error carrying its text.
 */
function abortReason(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}

/** Global `fetch`, real timers, and the system clock. */
export const productionEnvironment: DeviceFlowEnvironment = {
  fetch: (input, init) => globalThis.fetch(input, init),
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortReason(signal.reason))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReason(signal?.reason))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  }),
  now: () => Date.now(),
}
