/** JSON-safe views, results, and failures of the experimental `sessionSync` Remote namespace. */
import type {} from '@deepseek-ai/dsh-typert-protocol'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The action failed; `code` is the stable code of the underlying failure when it had one. */
    'sessionSync/failed': { readonly reason: string; readonly code?: string }
    /** Automatic sync cannot be enabled before the owner has seen a preview of what it uploads. */
    'sessionSync/preview-required': { readonly reason: string }
  }
}

/** The GitHub device code the owner types at `verificationUri`; it carries no credential. */
export interface SessionSyncLogin {
  /** Code to type, as GitHub formats it. */
  readonly userCode: string
  /** `https` address where the code is entered. */
  readonly verificationUri: string
  /** Epoch milliseconds after which GitHub rejects the code. */
  readonly expiresAt: number
}

/** A failure the owner can read; `code` is stable, `message` is for display. */
export interface SessionSyncProblem {
  readonly code: string
  readonly message: string
}

/** Everything the settings card shows. Never contains a token. */
export interface SessionSyncView {
  /** Whether GitHub accepts the stored sign-in. */
  readonly signedIn: boolean
  /** The signed-in account. */
  readonly account?: { readonly login: string }
  /** The private repository sessions sync to; absent until it has been found or created. */
  readonly repo?: { readonly name: string; readonly url: string }
  /** This device's id in the repository's manifests. */
  readonly deviceId: string
  /** Whether a sync pass is running. */
  readonly running: boolean
  /** Whether the timed sync runs. */
  readonly autoSync: boolean
  /** Whether this device holds the passphrase that lets API keys travel between devices. */
  readonly passphraseSet: boolean
  /** Epoch milliseconds of the newest finished pull or push. */
  readonly lastSyncAt?: number
  /** The newest failure that has not been cleared by a later success. */
  readonly lastError?: SessionSyncProblem
  /** The login in progress. */
  readonly login?: SessionSyncLogin
}

/** What an upload of the current sessions would send. */
export interface SessionSyncPreview {
  readonly events: number
  readonly bytes: number
  readonly commits: number
  /** Sessions with events to send. */
  readonly sessions: number
}
