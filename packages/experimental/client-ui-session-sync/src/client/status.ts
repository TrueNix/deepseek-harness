/** One reconnecting mirror of the Host's session sync view, shared by every rendering of the card. */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionSyncView } from '@deepseek-ai/dsh-session-sync-remote/types'
import type {} from '@deepseek-ai/dsh-session-sync-remote/remote'

/** The Host's latest view; `undefined` until the first report and while the stream is down. */
export type ViewStore = SnapshotStore<SessionSyncView | undefined>

/**
 * Follow the view once per Client plugin, independent of rendered pages.
 * @param ctx - mounted session sync Remote owner.
 * @returns the mirrored view and a disposer that joins the observation.
 */
export function observeView(ctx: Context): { state: ViewStore; dispose: () => Promise<void> } {
  const state: ViewStore = createSnapshotStore<SessionSyncView | undefined>(undefined)
  const down = (): void => { state.set(undefined) }
  const stream = ctx.remote.$stream<SessionSyncView>({
    name: 'Session sync view',
    open: signal => ctx.remote.sessionSync.follow(signal),
    ended: () => new RemoteStreamCarrierError('Session sync stream ended'),
    carrierFailed: down,
  })
  const following = (async () => {
    for await (const item of stream) {
      state.set(item.value)
      item.accept()
    }
  })().catch(down)
  return { state, dispose: async () => { await stream.dispose(); await following } }
}
