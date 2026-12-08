/** Browser entry for the optional session sync Remote contribution and settings card. */
import type { Context } from '@deepseek-ai/cordis'
import sessionSyncRemote from '@deepseek-ai/dsh-session-sync-remote/remote'
import { mountSessionSync } from './mount.ts'

export { inject } from './mount.ts'

/**
 * Activate the experimental session sync contribution.
 * @param ctx - Client runtime.
 * @returns complete UI and Remote disposer.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return await mountSessionSync(ctx, sessionSyncRemote)
}
