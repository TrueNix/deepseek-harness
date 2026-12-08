---
description: "GitHub device-flow sign-in service for session sync: how to configure the OAuth app, sign in, and read the stored token."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync-github

English | [中文](README.zh.md)

## Summary

`dsh-session-sync-github` signs the user in to GitHub with the OAuth device flow and keeps the resulting token as one credential record in `ctx.credentials`. It provides `ctx.sessionSyncGithub`, which finds or creates the private repository from the signed-in account alone, and `ctx.sessionSyncRemote`, the store the session-sync engine writes to: file reads, directory listings, and atomic multi-file commits in that repository. It does not choose what to upload.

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
| `repoName` | `deepseek-harness-sessions` | Preferred name of the sync repository, created in the signed-in account on first use |

```ts ignore-check
const attempt = await ctx.sessionSyncGithub.beginLogin()
console.log(`Open ${attempt.verificationUri} and enter ${attempt.userCode}`)
const account = await attempt.complete()   // waits for approval, then stores the token
await ctx.sessionSyncGithub.status()       // { signedIn: true, account } while GitHub accepts the token
await ctx.sessionSyncGithub.token()        // the token, for the sync engine
await ctx.sessionSyncGithub.ensureRepo()   // finds or creates the private sync repository
await ctx.sessionSyncGithub.assertRepoPrivate(repo)  // before every push
await ctx.sessionSyncGithub.logout()       // removes the stored record
```

Sign-in failures are `GithubAuthError` and repository failures are `GithubRepoError`, each with a stable `code`: `GITHUB_AUTH_EXPIRED`, `GITHUB_AUTH_DENIED`, `GITHUB_AUTH_ABORTED`, `GITHUB_AUTH_REJECTED`, `GITHUB_AUTH_REQUEST_FAILED`, `GITHUB_AUTH_BAD_RESPONSE`, `GITHUB_REPO_NOT_SIGNED_IN`, `GITHUB_REPO_UNAUTHORIZED`, `GITHUB_REPO_PUBLIC`, `GITHUB_REPO_NAME_TAKEN`, `GITHUB_REPO_MISMATCH`, `GITHUB_REPO_REDIRECTED`, `GITHUB_REPO_ABORTED`, `GITHUB_REPO_REQUEST_FAILED`, `GITHUB_REPO_BAD_RESPONSE`.

<a id="understand-the-implementation"></a>
## Understand the implementation

The token is a `grant` record at `session-sync-github/github-token`, holding the token, account login and id, granted scope, and host. A record for another host or with an invalid payload reads as signed out. Sign-in fails with `GITHUB_AUTH_REJECTED` when GitHub grants fewer scopes than requested. `status()` asks GitHub for the account: only HTTP 401 deletes the record, and only while it still holds the token that was checked. A rate limit, a 403, or a network failure throws and keeps the record, so an offline or limited device stays signed in. A renamed account updates the stored login. `logout()` deletes the record but cannot revoke the token on GitHub.

When the OAuth app has token expiration enabled, GitHub also returns a refresh token and an 8 hour lifetime; both are stored in the same record. The token is renewed one minute before it expires, without a client secret, and concurrent callers share one refresh because a refresh token works once. The record is rewritten only while it still holds the refresh token that was used, so a renewal by another process is read instead of overwritten. GitHub refusing the refresh token (it expired after 6 months or was used already) removes the sign-in, and a network failure keeps it. Apps without expiration issue tokens that never expire and have no refresh token.

`ensureRepo()` is idempotent and stores nothing: it reads the account login and id from GitHub and derives the repository from the login and `repoName`, so every device signed in to the same account reaches the same repository. A repository is reused only when it is a non-fork repository of that personal account, is private (not `internal`), and holds the marker file `.dsh-session-sync.json` naming this application. A repository without the marker is never written to; the next numeric suffix (`-2` to `-5`) is tried instead, and `GITHUB_REPO_NAME_TAKEN` follows when all five belong to other repositories. The one exception is an unmarked private repository with this application's description that holds nothing but the initial README: that is a repository whose marker write was interrupted, and it is marked and reused. A marked repository that has become public is refused with `GITHUB_REPO_PUBLIC`. A missing repository is created private with an initial commit, checked to be private and owned by the account, then marked. Requests never follow redirects: a renamed or transferred repository fails with `GITHUB_REPO_REDIRECTED` instead of being trusted under a new owner. `assertRepoPrivate()` looks the repository up by numeric id, requires the same id, the signed-in account as owner, no fork, and private visibility, and treats an answer it cannot confirm as unsafe. It cannot close the interval between the check and the push, so the sync engine checks again close to each push.

`sessionSyncRemote` finds the repository on first use and retries that lookup after a failure. `commit()` calls `assertRepoPrivate()`, then uploads each file as a blob, builds one tree on the branch head, creates one commit, and moves the branch with `force: false`. GitHub's refusal of a non-fast-forward update (HTTP 422) becomes `SyncRemoteConflictError` with nothing stored, so a device that lost the race reads again and retries. `listChildren()` uses the trees API and fails with `GITHUB_REPO_BAD_RESPONSE` when GitHub truncates a listing; a missing directory or an empty repository lists nothing. `read()` returns `undefined` for a missing file.

The device flow follows GitHub's protocol: it waits the interval GitHub names but never less than one second, adds at least five seconds on `slow_down`, retries network failures and server errors until the code expires, and requires the verification address to be HTTPS on the configured host. Device-flow requests do not follow redirects.

<a id="model-experience"></a>
## Model Experience

None, as GitHub sign-in stores a token and adds no model messages or tools.

#### KV Cache effect

This package changes no model request tokens or reusable prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Settings card only** — the [session sync bundle](../session-sync-bundle/README.md) shows the code in a settings card; no command or terminal flow shows it.
- **Push only** — the remote store supports uploads and reads, but the pull side and the encrypted credentials bundle follow in later packages.
- **One commit per request chain** — a commit sends one request per file plus four more, so a commit of many files is slow on a poor connection; the engine bounds commit size.
- **Personal accounts only** — the repository is created under the signed-in user, never under an organization.
- **Classic OAuth scope** — the device flow cannot issue a fine-grained token, so `repo` grants access to every repository the account can reach.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The stored record format (`token`, `login`, `scope`, `host`) is private to this package; a new field needs a reader that accepts the old record or a deliberate re-login. The token is a classic OAuth token, so it belongs in the credential store only and must never reach a session log or a synced file.

</details>
