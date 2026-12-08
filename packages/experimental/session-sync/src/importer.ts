/**
 * The local writer of a pull: creates imported sessions through the application's session services, so they are
 * announced like any new session, and appends to existing sessions through persistence.
 *
 * @module @deepseek-ai/dsh-session-sync/importer
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionImporter } from './pull.ts'

/** Services that create a session from events; the application's `sessionData` and `agents` satisfy them. */
export interface ImportServices<Data> {
  /** Creates the data of a session holding the events. */
  readonly sessionData: {
    create(header: SessionHeader, options: { readonly seed: readonly SessionEvent[]; readonly signal: AbortSignal }): Promise<Data>
  }
  /** Takes the data over as a created agent: stores the seed, announces the session, and releases it on dispose. */
  readonly agents: {
    createFromData(data: Data, options: { readonly mode: 'create'; readonly signal: AbortSignal }): Promise<{ dispose(): Promise<void> }>
  }
}

/** The dependencies of {@link createSessionImporter}. */
export interface ImporterOptions<Data> {
  /** Local durable sessions. */
  readonly persistence: SessionPersistence
  /** Session creation services, read when a session is imported; `undefined` while the application has none. */
  readonly services: () => ImportServices<Data> | undefined
  /** Cancels an import in progress. */
  readonly signal: AbortSignal
}

/**
 * Create the importer a puller writes through.
 * @param options - persistence, creation services, and cancellation.
 * @returns the importer. Creating fails with `SYNC_IMPORT_UNAVAILABLE` when the application has no session services.
 */
export function createSessionImporter<Data>(options: ImporterOptions<Data>): SessionImporter {
  return {
    async create(header, events) {
      const services = options.services()
      if (services === undefined) {
        throw new HarnessError('This application cannot create sessions from synced data.', 'SYNC_IMPORT_UNAVAILABLE')
      }
      const data = await services.sessionData.create(header, { seed: events, signal: options.signal })
      const agent = await services.agents.createFromData(data, { mode: 'create', signal: options.signal })
      await agent.dispose()
    },
    async append(id, events) {
      let handle: Awaited<ReturnType<SessionPersistence['open']>>
      try {
        handle = await options.persistence.open(id, 'write', { signal: options.signal })
      } catch (error) {
        // Another process, usually a running agent, holds the session; the next pull retries.
        if (error instanceof SessionAlreadyOwnedError) return false
        throw error
      }
      try {
        await handle.append(events, { signal: options.signal })
        await handle.flush()
      } finally {
        await handle.close()
      }
      return true
    },
  }
}
