---
description: "Enable experimental sync of sessions to a private GitHub repository, with a settings card for sign-in and auto sync."
kind: "package-bundle"
---

# @deepseek-ai/dsh-session-sync-bundle

English | [中文](README.zh.md)

## Summary

This optional bundle syncs sessions between devices through a private GitHub repository of the owner's. It composes [GitHub sign-in](../session-sync-github/README.md), the [sync engine](../session-sync/README.md), the [Remote controller](../session-sync-remote/README.md), and the [settings card](../client-ui-session-sync/README.md). Sessions are uploaded unencrypted.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Turn the bundle on in **Plugins**; the Desktop app enables it for a new profile. The bundle's details open with the card: sign in with GitHub, preview what an upload sends, then enable auto sync or sync once with Sync now. The repository is created private in the signed-in account and holds the sessions of every device signed in to that account.

The `session-sync-github` row carries the `clientId` of the OAuth app that signs the owner in. The `session-sync` row keeps its own `autoSync` timer off, because the `session-sync-remote` row runs the timed sync and saves the owner's choice; its `intervalMs`, `pollMs`, and `accountRefreshMs` are described in the [controller README](../session-sync-remote/README.md).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

`cordis.patch.yml` inserts four rows in order: `session-sync-github` with the OAuth `clientId`, `session-sync` with `autoSync: false`, `session-sync-remote`, and `ui-session-sync`. The package entry exports nothing at runtime. Desktop adds the bundle to the profile it creates for a new installation; an existing profile keeps its bundle list, and its owner enables the bundle in Plugins.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as the composed plugins upload stored sessions outside model requests.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Sessions can hold code, file contents, and command output, and they are uploaded unencrypted, so anyone with access to the GitHub account can read them. The bundle has no feature preview image yet, and its icon awaits designer review.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

`tests/loader-composition.spec.ts` applies the real patch as a profile layer over a credential store and runs sign-in, repository creation, preview, timed sync, and sync against an in-memory GitHub reached through `fetch`.

</details>
