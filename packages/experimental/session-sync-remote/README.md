---
description: "Remote controller for GitHub sign-in, upload preview, manual sync, and the persisted automatic session sync of the settings card."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync-remote

English | [中文](README.zh.md)

## Summary

`ctx.sessionSyncControl` serves the experimental `sessionSync` Remote namespace. It lets a Client sign the owner in to GitHub with the device flow, preview what an upload would send, start a sync, and turn automatic sync on or off. The Host keeps the login attempt, the GitHub token, and the sync timer; the Client reads one JSON view and never receives a token. The controller adds no Session event and no model input.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The [session sync bundle](../session-sync-bundle/README.md) enables this row after [GitHub sign-in](../session-sync-github/README.md) and the [sync engine](../session-sync/README.md), whose own `autoSync` stays `false`. The row takes `intervalMs` (60000, at least 1000) between timed passes, `pollMs` (2000, at least 100) between reads of the sync status for a following Client, and `accountRefreshMs` (60000, at least 1000) before a following Client causes the next GitHub account check. `autoSync` (`false`) is the saved preference, written by `setAutoSync` into this plugin's profile entry.

`follow(signal)` streams the view once per change: `signedIn`, `account.login`, the private repository's `name` and `url` once it has been found or created, `deviceId`, `running`, `autoSync`, `lastSyncAt` (the newer of the last pull and push), `lastError` (`code` and `message`), and `login` (`userCode`, `verificationUri`, `expiresAt`) while a sign-in waits for approval. `beginLogin()` requests the device code, keeps the attempt on the Host, publishes the code through `follow`, and returns it; the approval is awaited in the background, and a later call replaces the attempt. `cancelLogin()` abandons it. `logout()` removes the stored sign-in and turns automatic sync off. `preview()` plans an upload without storing anything and returns `events`, `bytes`, `commits`, and the number of `sessions` that would be pushed. `syncNow()` pulls, then pushes. `setAutoSync(enabled)` saves the preference; enabling it requires a finished `preview()` since the last sign-in change.

A failed action rejects with `sessionSync/failed`, carrying the underlying stable `code` when the failure had one, and `setAutoSync(true)` without a preview rejects with `sessionSync/preview-required`. `setPassphrase(passphrase)` stores the passphrase that encrypts the API keys the sync engine uploads with the sessions (the first device chooses it, a later device must enter the same one) and `clearPassphrase()` removes it from this device; the view's `passphraseSet` reports whether it is held, and the passphrase is never part of a view or an error.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The service key is `sessionSyncControl` because `sessionSyncRemote` already names the repository store; the wire namespace is `sessionSync`. A follower reads the cheap sync status every `pollMs` and wakes at once after each action. The GitHub account is checked on the first follow, after a login or logout, and again once `accountRefreshMs` has passed; checks run one after another, and a failure shows as `lastError` without hiding the earlier account. A newly signed-in account triggers one repository lookup, which creates the private repository when none exists.

The preference is a volatile `autoSync` field of this plugin's configuration. `setAutoSync` writes it with `ctx.settings.update` into the plugin's profile entry and fails when the settings service or the entry is missing; `loader/volatile-update` then starts or stops the interval timer. A timed pass skips while signed out, runs `sessionSync.sync()`, never overlaps an earlier tick, and leaves its failure to `sessionSync.status().lastError`.

The preview-first rule is enforced here, not only in the card: the flag clears with every sign-in change, and `logout()` saves `autoSync: false` before it removes the sign-in, so signing in again uploads nothing until the owner has seen a preview. All six methods are owner-only in the liveshare viewer classification.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as the controller signs in and uploads sessions outside model requests.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Sessions are uploaded to the owner's private repository unencrypted, so anyone with access to the GitHub account can read them. The preview shows totals, not contents. A sign-in check that fails offline keeps the earlier account in the view and reports the failure as `lastError`.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

`tests/controller.spec.ts` covers every method and the timer over doubles of `sessionSync` and `sessionSyncGithub`. The [bundle's composition test](../session-sync-bundle/tests/loader-composition.spec.ts) runs the real sign-in, repository lookup, preview, timed sync, and sync against an in-memory GitHub.

</details>
