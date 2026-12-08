---
description: "会话同步的 GitHub 设备流登录服务：如何配置 OAuth 应用、登录并读取已保存的令牌。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync-github

[English](README.md) | 中文

## 概述

`dsh-session-sync-github` 通过 OAuth 设备流让用户登录 GitHub，并把得到的令牌作为一条凭据记录保存在 `ctx.credentials` 中。它提供 `ctx.sessionSyncGithub`，仅凭已登录账号查找或创建私有仓库，并提供 `ctx.sessionSyncRemote`，即会话同步引擎写入的存储：在该仓库中读取文件、列出目录和原子地提交多个文件。它不决定上传什么。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延后事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

注册一个启用设备流的 GitHub OAuth 应用，然后在凭据存储之后挂载本插件：

```yaml
- name: '@deepseek-ai/dsh-session-sync-github'
  config:
    clientId: Iv1.0123456789abcdef
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `clientId` | 必填 | OAuth 应用的客户端 ID，它是公开信息，不是机密 |
| `host` | `github.com` | GitHub 主机，或 GitHub Enterprise Server 主机名 |
| `scope` | `repo` | 以空格分隔的 OAuth 权限范围；`repo` 可访问私有仓库 |
| `repoName` | `deepseek-harness-sessions` | 同步仓库的首选名称，首次使用时在已登录账号下创建 |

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

登录失败以 `GithubAuthError` 抛出，仓库失败以 `GithubRepoError` 抛出，二者都带稳定的 `code`：`GITHUB_AUTH_EXPIRED`、`GITHUB_AUTH_DENIED`、`GITHUB_AUTH_ABORTED`、`GITHUB_AUTH_REJECTED`、`GITHUB_AUTH_REQUEST_FAILED`、`GITHUB_AUTH_BAD_RESPONSE`、`GITHUB_REPO_NOT_SIGNED_IN`、`GITHUB_REPO_UNAUTHORIZED`、`GITHUB_REPO_PUBLIC`、`GITHUB_REPO_NAME_TAKEN`、`GITHUB_REPO_MISMATCH`、`GITHUB_REPO_REDIRECTED`、`GITHUB_REPO_ABORTED`、`GITHUB_REPO_REQUEST_FAILED`、`GITHUB_REPO_BAD_RESPONSE`。

<a id="understand-the-implementation"></a>
## 理解实现

令牌是位于 `session-sync-github/github-token` 的 `grant` 记录，包含令牌、账号登录名与 ID、已授予的权限范围和主机。属于其他主机或载荷无效的记录按未登录处理。GitHub 授予的权限范围少于请求时，登录以 `GITHUB_AUTH_REJECTED` 失败。`status()` 会向 GitHub 查询账号：只有 HTTP 401 才会删除记录，且仅当记录仍保存着被检查的那个令牌。限流、403 或网络失败会抛出错误并保留记录，因此离线或被限流的设备仍保持登录。账号改名后会更新已保存的登录名。`logout()` 删除记录，但无法在 GitHub 上吊销令牌。

当 OAuth 应用启用了令牌过期时，GitHub 还会返回刷新令牌和 8 小时的有效期，两者都保存在同一条记录中。令牌会在过期前一分钟续期，无需客户端密钥，并发调用方共用一次刷新，因为刷新令牌只能使用一次。只有当记录仍持有所用的刷新令牌时才会重写记录，因此其他进程已完成的续期会被读取而不是被覆盖。GitHub 拒绝刷新令牌（6 个月后过期或已被使用）会移除登录，网络失败则保留登录。未启用过期的应用签发的令牌永不过期，也没有刷新令牌。

`ensureRepo()` 是幂等的且不保存任何状态：它从 GitHub 读取账号登录名与 ID，并由登录名和 `repoName` 推导出仓库，因此登录同一账号的所有设备都会访问同一个仓库。只有当仓库是该个人账号下的非 fork 仓库、为私有（而非 `internal`）并包含标明本应用的标记文件 `.dsh-session-sync.json` 时才会复用它。没有标记的仓库绝不会被写入，而是改试下一个数字后缀（`-2` 到 `-5`），五个名称都属于其他仓库时返回 `GITHUB_REPO_NAME_TAKEN`。唯一的例外是：带有本应用描述、只含初始 README 的未标记私有仓库，它是标记写入被中断的仓库，会被写入标记并复用。带标记但已变为公开的仓库会以 `GITHUB_REPO_PUBLIC` 拒绝。仓库不存在时会创建带初始提交的私有仓库，确认其为私有且属于该账号后再写入标记。请求从不跟随重定向：被改名或转移的仓库会以 `GITHUB_REPO_REDIRECTED` 失败，而不是在新所有者下被信任。`assertRepoPrivate()` 按数字 ID 查询仓库，要求 ID 相同、所有者为已登录账号、不是 fork 且可见性为私有，无法确认时按不安全处理。它无法覆盖检查与推送之间的间隔，因此同步引擎需在每次推送前临近处再次检查。

`sessionSyncRemote` 在首次使用时查找仓库，查找失败后会重试。`commit()` 先调用 `assertRepoPrivate()`，再把每个文件作为 blob 上传，基于分支头构建一棵树并创建一个提交，最后以 `force: false` 移动分支。GitHub 拒绝非快进更新（HTTP 422）时转为 `SyncRemoteConflictError` 且不保存任何内容，因此竞争失败的设备会重新读取并重试。`listChildren()` 使用 trees API，GitHub 截断列表时以 `GITHUB_REPO_BAD_RESPONSE` 失败；目录不存在或仓库为空时列表为空。`read()` 对不存在的文件返回 `undefined`。

设备流按 GitHub 指定的间隔等待但不少于一秒，收到 `slow_down` 时至少增加五秒，网络失败和服务器错误会重试直到验证码过期，并要求验证地址是已配置主机上的 HTTPS 地址。设备流请求不跟随重定向。

<a id="model-experience"></a>
## 模型体验

无，因为 GitHub 登录只保存令牌，不增加模型消息或工具。

#### KV Cache effect

本包不改变模型请求的 token 数量或可复用的前缀。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- **只有设置卡片** — [会话同步 Bundle](../session-sync-bundle/README.zh.md)在设置卡片中显示验证码；没有命令或终端流程显示它。
- **仅推送** — 远端存储支持上传和读取，拉取端与加密凭据包将在后续包中提供。
- **每次提交的请求链较长** — 一次提交为每个文件发送一个请求，另加四个请求，网络较差时包含大量文件的提交较慢；引擎会限制提交大小。
- **仅支持个人账号** — 仓库只在已登录用户名下创建，不会在组织下创建。
- **经典 OAuth 权限范围** — 设备流无法签发细粒度令牌，因此 `repo` 会授予该账号可访问的所有仓库。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作背景——点击展开</summary>

保存的记录格式（`token`、`login`、`scope`、`host`）为本包私有；新增字段需要读取方兼容旧记录，或明确要求重新登录。令牌是经典 OAuth 令牌，只能存放在凭据存储中，绝不能进入会话日志或被同步的文件。

</details>
