/** Source-safe lifecycle for the optional session sync Remote and settings card. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionSyncPreview } from '@deepseek-ai/dsh-session-sync-remote/types'
import type {} from '@deepseek-ai/dsh-session-sync-remote/remote'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SessionSyncSettings, type SessionSyncSettingsInjected } from './SessionSyncSettings.tsx'
import { en, ja, es, fr, de, ru, pt, NS, zh } from './locales.ts'
import { observeView } from './status.ts'

export const inject = ['remote', 'slots', 'locale']

/** Package whose bundle details carry the session sync card. */
const BUNDLE = '@deepseek-ai/dsh-session-sync-bundle'

/** Unwrap one Remote result: a refusal becomes the thrown error the card reports. */
function unwrap<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Error }): T {
  if (!result.ok) throw result.error
  return result.value
}

function registerUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }))
  const view = observeView(ctx)
  ctx.effect(() => view.dispose)
  // One set of verbs for every rendering of the card.
  const settings: SessionSyncSettingsInjected = {
    hooks: { sessionSync: view.state },
    beginLogin: async () => { unwrap(await ctx.remote.sessionSync.beginLogin()) },
    cancelLogin: async () => { unwrap(await ctx.remote.sessionSync.cancelLogin()) },
    logout: async () => { unwrap(await ctx.remote.sessionSync.logout()) },
    preview: async (): Promise<SessionSyncPreview> => unwrap(await ctx.remote.sessionSync.preview()),
    syncNow: async () => { unwrap(await ctx.remote.sessionSync.syncNow()) },
    setAutoSync: async (enabled) => { unwrap(await ctx.remote.sessionSync.setAutoSync(enabled)) },
    setPassphrase: async (passphrase) => { unwrap(await ctx.remote.sessionSync.setPassphrase(passphrase)) },
    clearPassphrase: async () => { unwrap(await ctx.remote.sessionSync.clearPassphrase()) },
  }
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config', key: BUNDLE, locale: NS, inject: () => settings,
  }, SessionSyncSettings))
}

/**
 * Mount this experimental namespace without adding it to stable API Remotes.
 * @param ctx - Client runtime owning the Remote, dictionaries and slots.
 * @param contribution - generated session sync Remote definitions.
 * @returns disposer joining UI and Remote withdrawal.
 */
export async function mountSessionSync(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.sessionSync', 'slots', 'locale'], registerUi)
  try { await ui } catch (error) { await ui.dispose(); await disposeRemote(); throw error }
  return async () => { await ui.dispose(); await disposeRemote() }
}
