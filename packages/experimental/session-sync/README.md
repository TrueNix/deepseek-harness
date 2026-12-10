---
description: "Session upload engine: how sessions are pushed to a remote store as immutable event segments, the remote layout, and the service API."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync

English | [中文](README.zh.md)

## Summary

`dsh-session-sync` uploads every durable session to a remote store as immutable, compressed event segments, on a timer and on demand. It also downloads sessions other devices uploaded: it imports missing sessions, appends to sessions that are behind, and imports a diverged remote history as a separate session. It provides `ctx.sessionSync` and needs a provider of `ctx.sessionSyncRemote`, such as `@deepseek-ai/dsh-session-sync-github`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin after `sessionPersistence`, a remote provider, and the credential store:

```yaml
- name: '@deepseek-ai/dsh-session-sync'
  config:
    autoSync: true
```

| Field | Default | Meaning |
|---|---|---|
| `autoSync` | `false` | Run a pass every `intervalMs` while the plugin is mounted |
| `intervalMs` | `60000` | Milliseconds between automatic passes |
| `maxSegmentEvents` | `2000` | Most events in one segment file |
| `maxCommitBytes` | `20971520` | Most segment bytes in one remote commit |
| `conflictRetries` | `3` | Times a pass starts over after the remote changed under it |

```ts ignore-check
const plan = await ctx.sessionSync.preview()    // dry run: events, bytes, and commits an upload would send; stores nothing
const report = await ctx.sessionSync.syncNow()  // joins a running pass; resolves with the per-session outcomes
const pulled = await ctx.sessionSync.pullNow() // downloads sessions from the remote
const both = await ctx.sessionSync.sync()       // pull, push, then API keys when a passphrase is set; the timer runs this
await ctx.sessionSync.continueHere(id)           // take a session over here, without asking
await ctx.sessionSync.holders()                 // which device holds each synced session
await ctx.sessionSync.credentials.setPassphrase('a passphrase')  // once per device; the first device chooses it
ctx.sessionSync.status()                        // { deviceId, running, lastSuccess?, lastError? }
```

`preview()` plans a pass without writing and is never joined to a running upload. `autoSync` is off by default, so mounting the plugin alone uploads nothing. A failed pass throws the provider's error, or `SYNC_REMOTE_CONFLICT` when the remote kept changing. Automatic passes never throw; their failure appears in `status().lastError` with a stable `code`.

<a id="understand-the-implementation"></a>
## Understand the implementation

Each session has a directory `sessions/<id>/` in the remote store, where `<id>` is the URI-encoded session id with dot-only names escaped. It holds `manifest.json`, which records the layout version, the writing device, the session header, the event count, and the segment list with a SHA-256 of each file, and `seg-<first>-<last>.jsonl.zst`, a Zstandard-compressed JSON Lines file of events whose sequence numbers run from `first` to `last`. Segments are never rewritten, so a push uploads only events beyond the remote event count.

A pass is stateless: it flushes persistence, lists the local sessions, and for each one reads the remote manifest as the cursor. Sessions whose persistence revision did not change since the last successful pass are skipped. The hash of the local event at the remote event count minus one must equal the manifest's recorded hash, or both events must be resume markers (`session/end-seed` without inheritance data, which a device appends each time it restores a session, so two devices that merely opened a session differ only there); any other mismatch means the remote is ahead or the histories diverged, and that session is reported as such and not written. A session whose unsent events are all resume markers is not uploaded. When the remote tail consists only of resume markers and the local history matches the remote one just before them, the local events replace that tail, shortening the segment that held it. A directory without a readable manifest stops the pass instead of being overwritten. Segments and manifests go out in commits of at most `maxCommitBytes`, each commit atomic through the provider, and the revision cache is updated only after every commit of the pass succeeded. A `SYNC_REMOTE_CONFLICT` restarts the pass up to `conflictRetries` times. Concurrent `syncNow()` calls and timer passes share one pass.

A pull lists the remote session directories and compares each manifest with the local log. A session absent locally is imported through the application's `sessionData` and `agents` services, so it is announced like a new session; without those services the import fails per session with `SYNC_IMPORT_UNAVAILABLE`. A local log that is a prefix of the remote one receives the missing events through persistence, and a session another process is writing is reported `busy` and retried on the next pull. A local log that is a prefix of the remote one in the other direction is `ahead` and left to the push. When the logs differ at the same position, the remote history is imported under the id `<id>-<first 8 characters of the writer's device id>` and both histories stay; a later pull finds that session and does nothing. Sessions with an inherited prefix, a header of another format version, or a manifest of another layout version are reported `unsupported`. Segments are checked against their recorded hash and sequence before anything is written, and a decompressed segment is limited to 256 MiB.

Each manifest names the device that holds the session in `lease`. A device becomes the holder by pushing new events for the session, and `continueHere(id)` takes a session over without asking: it first brings the session level with the remote, so the device continues from the newest history, then records itself as holder. A device that is ahead uploads its events, which takes the lease; one that is level commits a manifest-only update and retries when the remote changed. A session another process is writing locally returns `busy`, and a session whose local and remote histories differ returns `forked` with the id of the imported remote history while the local one stays untouched. The holder is a record of who continued last, not a lock: nothing stops two devices from writing at once, and the divergence rule above then keeps both histories.

API keys sync through one encrypted file, `credentials/bundle.json`. Only `api-key` records and references stored by the credential provider (the keys typed for a custom provider, such as `ACME_API_KEY`) are included; grants, such as the GitHub token, stay on their device. The file holds a scrypt-derived key (32 MiB of memory) and an AES-256-GCM ciphertext, so the repository shows neither the keys nor their names. The passphrase is stored on each device as the credential record `session-sync/passphrase` in whatever store `ctx.credentials` uses; a reader refuses a bundle that asks for more than 128 MiB of key derivation. `credentials.sync()` stores keys the bundle has and the device lacks, never overwrites a local key or reference, and uploads the union when it differs from the bundle, so for a key two devices hold with different values the last device to sync decides the shared value. A wrong passphrase leaves the bundle untouched. A key sync failure inside `sync()` appears in `status().lastError` and does not fail the session sync.

The device id is a credential record `session-sync/device-id`, created on first use, so each installation names itself in manifests without a configured value.

<a id="model-experience"></a>
## Model Experience

None, as session upload reads the session log and adds no model messages or tools.

#### KV Cache effect

This package changes no model request tokens or reusable prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The holder is not a lock** — two devices that both continue a session before syncing diverge, and each receives the other's history as a separate session; the local diverged history is not uploaded under the fork id.
- **No automatic trigger** — `continueHere` is a service call; the application must call it when the user opens a session on this device.
- **Inherited sessions are not pulled** — forked sessions with an inherited prefix are reported `unsupported`.
- **No workspace attachment** — an imported session is not added to a workspace.
- **Keys sync only when the app stores them** — keys read from the environment or a dotenv file are not stored by the credential provider and are not synced, and provider profiles in settings are not synced, so a device that receives a key still needs the provider entry; deletions of keys do not propagate; and no OS keychain backs the passphrase.
- **Sessions upload unredacted** — events leave the device exactly as stored; the redaction and segment encryption toggles are not built.
- **Preview is advisory** — `preview()` reports sizes at one moment, and nothing makes the first upload wait for the user to read it; the sign-in UI must call it before enabling `autoSync`.
- **Sequential commits** — a pass commits one batch at a time, so a large backlog is slow.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`SYNC_LAYOUT_VERSION` changes only when an old reader could misread a new manifest; readers must refuse a manifest with another version. The event hash is the SHA-256 of the canonical JSON of the event (sorted keys), so it is stable across devices and JSON key order. The remote store is a Service Definition: the engine owns the layout, and a provider only moves bytes.

</details>
