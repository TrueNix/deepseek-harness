---
description: "GitHub device-flow sign-in service for session sync: how to configure the OAuth app, sign in, and read the stored token."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync-github

English | [中文](README.zh.md)

## Summary

`dsh-session-sync-github` signs the user in to GitHub with the OAuth device flow and keeps the resulting token as one credential record in `ctx.credentials`. It provides `ctx.sessionSyncGithub`, which the session-sync engine uses to reach a private repository. This package covers sign-in only; it does not read or write sessions.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Register a GitHub OAuth app with the device flow enabled, then mount the plugin after the credential store:

```yaml
- name: '@deepseek-ai/dsh-session-sync-github'
  config:
    clientId: Iv1.0123456789abcdef
```

| Field | Default | Meaning |
|---|---|---|
| `clientId` | required | Client id of the OAuth app. It is public, not a secret |
| `host` | `github.com` | GitHub host, or a GitHub Enterprise Server host name |
| `scope` | `repo` | Space-separated OAuth scopes; `repo` reaches private repositories |

```ts
const attempt = await ctx.sessionSyncGithub.beginLogin()
console.log(`Open ${attempt.verificationUri} and enter ${attempt.userCode}`)
const account = await attempt.complete()   // waits for approval, then stores the token
await ctx.sessionSyncGithub.status()       // { signedIn: true, account } while GitHub accepts the token
await ctx.sessionSyncGithub.token()        // the token, for the sync engine
await ctx.sessionSyncGithub.logout()       // removes the stored record
```

Failures are `GithubAuthError` with a stable `code`: `GITHUB_AUTH_EXPIRED`, `GITHUB_AUTH_DENIED`, `GITHUB_AUTH_ABORTED`, `GITHUB_AUTH_REJECTED`, `GITHUB_AUTH_REQUEST_FAILED`, `GITHUB_AUTH_BAD_RESPONSE`.

<a id="understand-the-implementation"></a>
## Understand the implementation

The token is a `grant` record at `session-sync-github/github-token`, holding the token, account login, granted scope, and host. A record for another host or with an invalid payload reads as signed out. `status()` asks GitHub for the account: a rejected token (HTTP 401 or 403) deletes the record, while a network failure throws and keeps it, so an offline device stays signed in. `logout()` deletes the record but cannot revoke the token on GitHub.

The device flow follows GitHub's protocol: it waits the interval GitHub names, adds five seconds on `slow_down` without a new interval, and stops at the code's expiry.

<a id="model-experience"></a>
## Model Experience

None, as GitHub sign-in stores a token and adds no model messages or tools.

#### KV Cache effect

This package changes no model request tokens or reusable prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No user interface** — sign-in is available only through the service API. A settings card or command that shows the code is not built yet.
- **Sync engine not built** — the token has no consumer yet; segment upload, pull, and the encrypted credentials bundle follow in later packages.
- **Classic OAuth scope** — the device flow cannot issue a fine-grained token, so `repo` grants access to every repository the account can reach.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The stored record format (`token`, `login`, `scope`, `host`) is private to this package; a new field needs a reader that accepts the old record or a deliberate re-login. The token is a classic OAuth token, so it belongs in the credential store only and must never reach a session log or a synced file.

</details>
