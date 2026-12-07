---
description: "Session upload engine: how sessions are pushed to a remote store as immutable event segments, the remote layout, and the service API."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync

English | [中文](README.zh.md)

## Summary

`dsh-session-sync` uploads every durable session to a remote store as immutable, compressed event segments, on a timer and on demand. It provides `ctx.sessionSync` and needs a provider of `ctx.sessionSyncRemote`, such as `@deepseek-ai/dsh-session-sync-github`. This package covers the push side only: it never downloads or changes a local session.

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

```ts
const plan = await ctx.sessionSync.preview()    // dry run: events, bytes, and commits an upload would send; stores nothing
const report = await ctx.sessionSync.syncNow()  // joins a running pass; resolves with the per-session outcomes
ctx.sessionSync.status()                        // { deviceId, running, lastSuccess?, lastError? }
```

`preview()` plans a pass without writing and is never joined to a running upload. `autoSync` is off by default, so mounting the plugin alone uploads nothing. A failed pass throws the provider's error, or `SYNC_REMOTE_CONFLICT` when the remote kept changing. Automatic passes never throw; their failure appears in `status().lastError` with a stable `code`.

<a id="understand-the-implementation"></a>
## Understand the implementation

Each session has a directory `sessions/<id>/` in the remote store, where `<id>` is the URI-encoded session id with dot-only names escaped. It holds `manifest.json`, which records the layout version, the writing device, the session header, the event count, and the segment list with a SHA-256 of each file, and `seg-<first>-<last>.jsonl.zst`, a Zstandard-compressed JSON Lines file of events whose sequence numbers run from `first` to `last`. Segments are never rewritten, so a push uploads only events beyond the remote event count.

A pass is stateless: it flushes persistence, lists the local sessions, and for each one reads the remote manifest as the cursor. Sessions whose persistence revision did not change since the last successful pass are skipped. The hash of the local event at the remote event count minus one must equal the manifest's recorded hash; a mismatch means the remote is ahead or the histories diverged, and that session is reported as such and not written. A directory without a readable manifest stops the pass instead of being overwritten. Segments and manifests go out in commits of at most `maxCommitBytes`, each commit atomic through the provider, and the revision cache is updated only after every commit of the pass succeeded. A `SYNC_REMOTE_CONFLICT` restarts the pass up to `conflictRetries` times. Concurrent `syncNow()` calls and timer passes share one pass.

The device id is a credential record `session-sync/device-id`, created on first use, so each installation names itself in manifests without a configured value.

<a id="model-experience"></a>
## Model Experience

None, as session upload reads the session log and adds no model messages or tools.

#### KV Cache effect

This package changes no model request tokens or reusable prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Push only** — pulling sessions to another device, lease takeover, and fork-import of diverged histories are not built.
- **Sessions upload unredacted** — events leave the device exactly as stored; the redaction and segment encryption toggles are not built.
- **Preview is advisory** — `preview()` reports sizes at one moment, and nothing makes the first upload wait for the user to read it; the sign-in UI must call it before enabling `autoSync`.
- **Sequential commits** — a pass commits one batch at a time, so a large backlog is slow.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`SYNC_LAYOUT_VERSION` changes only when an old reader could misread a new manifest; readers must refuse a manifest with another version. The event hash is the SHA-256 of the canonical JSON of the event (sorted keys), so it is stable across devices and JSON key order. The remote store is a Service Definition: the engine owns the layout, and a provider only moves bytes.

</details>
