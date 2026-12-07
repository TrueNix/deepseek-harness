/** An in-memory remote store with atomic commits and injectable failures, for the push tests. */

import { SyncRemoteConflictError } from '../src/remote.ts'
import type { RemoteFile, SyncRemote } from '../src/remote.ts'

/** The fake and what it recorded. */
export class FakeRemote implements SyncRemote {
  readonly files = new Map<string, Uint8Array>()
  readonly commits: Array<{ message: string; paths: string[] }> = []
  listings = 0
  reads = 0
  /** Errors the next commits throw, one per call, before storing anything. */
  readonly commitFailures: Error[] = []
  /** Runs at the start of every listing, for example to cancel the pass while it is listing. */
  onList: (() => void) | undefined
  /** Error the next listing throws. */
  listFailure: unknown

  listChildren(directory: string): Promise<readonly string[]> {
    this.listings += 1
    this.onList?.()
    // The engine must survive a provider that rejects with a value that is not an Error.
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors
    if (this.listFailure !== undefined) return Promise.reject(this.listFailure)
    const names = new Set<string>()
    for (const path of this.files.keys()) {
      if (path.startsWith(`${directory}/`)) names.add(path.slice(directory.length + 1).split('/')[0] as string)
    }
    return Promise.resolve([...names])
  }

  read(path: string): Promise<Uint8Array | undefined> {
    this.reads += 1
    return Promise.resolve(this.files.get(path))
  }

  commit(files: readonly RemoteFile[], message: string): Promise<void> {
    const failure = this.commitFailures.shift()
    if (failure !== undefined) return Promise.reject(failure)
    this.commits.push({ message, paths: files.map(file => file.path) })
    for (const file of files) this.files.set(file.path, file.content)
    return Promise.resolve()
  }

  /** A conflict error, as a provider raises it when the remote moved. */
  static conflict(): SyncRemoteConflictError {
    return new SyncRemoteConflictError('remote moved')
  }
}
