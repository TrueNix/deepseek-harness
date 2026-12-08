---
description: "Settings card for signing in to GitHub, previewing an upload, and syncing sessions to a private repository."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-sync

English | [中文](README.zh.md)

## Summary

This Client plugin adds the session sync card to the bundle details of the [session sync bundle](../session-sync-bundle/README.md). The card talks to the [`sessionSync` Remote](../session-sync-remote/README.md): it signs the owner in to GitHub with a device code, shows the account, the private repository, and the last sync, and runs a preview, a sync, and automatic sync. When signed in, it also takes the passphrase that encrypts API keys synced with the sessions.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Signed out, the card explains that sessions go to a private GitHub repository of the owner's and are uploaded unencrypted, and offers Sign in with GitHub. After the click it shows the device code in large type, an Open GitHub link that opens the verification address in a new tab, and Cancel; the card follows the sign-in on its own and switches to the signed-in state when GitHub confirms it.

Signed in, the card shows the account, a link to the repository, the last sync time or Not synced yet, and the latest error. Preview upload asks the Host what an upload would send and shows the events, sessions, and size. Auto sync can be turned on only after that: the Enable auto sync and upload button appears with the totals, and the Auto sync switch stays disabled until then. While auto sync is on, the switch turns it off. Sync now pulls and pushes at once, and Sign out removes the sign-in and turns auto sync off. Every control is disabled while one action runs.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

`observeView` follows `sessionSync.follow` once per Client plugin and mirrors the latest view in a snapshot store; the card reads it through the injected `useSessionSync` hook and shows a not-ready line while the store is empty. The six verbs unwrap the Remote result and throw its error, and the card turns a rejection into a generic failure line only when the view carries no `lastError` of its own. The preview totals are local state of the signed-in section, so they disappear with sign-out. The card registers in `plugins.bundle.config` under the key `@deepseek-ai/dsh-session-sync-bundle`, with the `session-sync` dictionary in all eight languages.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as the card controls session upload outside model requests.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The rendered card has not been compared in the Desktop and Web builds in light and dark themes. The Host's error message is shown as written, in English, beside its stable code.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

`tests/settings.client.spec.tsx` pins each state of the card, `tests/mount.client.spec.ts` the registration and the verbs over a mounted Remote double, and `tests/status.client.spec.ts` the stream mirror. The package entry imports the generated Remote contribution, which exists only after a build, so it is excluded from source coverage; the bundle's composition test exercises the Host side.

</details>
