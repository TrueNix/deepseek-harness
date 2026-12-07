/**
 * The device id: a random identity of this installation that names the writer in each manifest. It is kept as a
 * credential record because that store is local to the device and never synced.
 *
 * @module @deepseek-ai/dsh-session-sync/device
 */

import { randomUUID } from 'node:crypto'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import z from 'zod'

/** Scope of the credential record: the plugin's registered name. */
export const PLUGIN_NAME = 'session-sync'

const deviceSchema = z.object({ id: z.string().min(1) })

/**
 * Read this device's id, creating it on first use.
 * @param credentials - the credential store.
 * @returns the stable device id.
 */
export async function loadDeviceId(credentials: CredentialProvider): Promise<string> {
  const key = credentialKey(PLUGIN_NAME, 'device-id')
  let id = ''
  await credentials.modifyRecord(key, (current) => {
    const existing = current?.kind === 'grant' ? deviceSchema.safeParse(current.payload) : undefined
    if (existing?.success === true) {
      id = existing.data.id
      return Promise.resolve(undefined)
    }
    id = randomUUID()
    return Promise.resolve({ kind: 'grant', payload: { id } })
  })
  return id
}
