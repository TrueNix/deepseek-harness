/**
 * The remote store Service Definition: a path-addressed store with atomic multi-file commits. The sync engine owns the
 * layout; a provider package (for example the GitHub provider) only moves bytes.
 *
 * @module @deepseek-ai/dsh-session-sync/remote
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** One file of a commit. */
export interface RemoteFile {
  /** Repository-relative path using `/`. */
  readonly path: string
  /** File content. */
  readonly content: Uint8Array
}

/** A path-addressed remote store. */
export interface SyncRemote {
  /**
   * List the entries directly below a directory.
   * @param directory - repository-relative directory path; a missing directory lists nothing.
   * @param signal - cancellation.
   * @returns entry names, without the directory prefix.
   */
  listChildren(directory: string, signal?: AbortSignal): Promise<readonly string[]>
  /**
   * Read one file.
   * @param path - repository-relative path.
   * @param signal - cancellation.
   * @returns the content, or `undefined` when the file does not exist.
   */
  read(path: string, signal?: AbortSignal): Promise<Uint8Array | undefined>
  /**
   * Add or replace files in one atomic commit: either every file is stored or none is.
   * @param files - the files; paths are unique.
   * @param message - commit message.
   * @param signal - cancellation.
   * @throws SyncRemoteConflictError when the remote changed since the commit was prepared and nothing was stored.
   */
  commit(files: readonly RemoteFile[], message: string, signal?: AbortSignal): Promise<void>
}

/** The remote changed while a commit was being prepared; nothing was stored and the caller should read again. */
export class SyncRemoteConflictError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'SYNC_REMOTE_CONFLICT', options)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The remote store session sync writes to; provided by a remote provider package. */
    sessionSyncRemote: SyncRemote
  }
}
