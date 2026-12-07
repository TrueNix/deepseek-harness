---
description: "会话同步的 GitHub 设备流登录服务：如何配置 OAuth 应用、登录并读取已保存的令牌。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync-github

[English](README.md) | 中文

## 概述

`dsh-session-sync-github` 通过 OAuth 设备流让用户登录 GitHub，并把得到的令牌作为一条凭据记录保存在 `ctx.credentials` 中。它提供 `ctx.sessionSyncGithub`，供会话同步引擎访问私有仓库。本包只负责登录，不读写会话。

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

```ts
const attempt = await ctx.sessionSyncGithub.beginLogin()
console.log(`Open ${attempt.verificationUri} and enter ${attempt.userCode}`)
const account = await attempt.complete()   // waits for approval, then stores the token
await ctx.sessionSyncGithub.status()       // { signedIn: true, account } while GitHub accepts the token
await ctx.sessionSyncGithub.token()        // the token, for the sync engine
await ctx.sessionSyncGithub.logout()       // removes the stored record
```

失败以带稳定 `code` 的 `GithubAuthError` 抛出：`GITHUB_AUTH_EXPIRED`、`GITHUB_AUTH_DENIED`、`GITHUB_AUTH_ABORTED`、`GITHUB_AUTH_REJECTED`、`GITHUB_AUTH_REQUEST_FAILED`、`GITHUB_AUTH_BAD_RESPONSE`。

<a id="understand-the-implementation"></a>
## 理解实现

令牌是位于 `session-sync-github/github-token` 的 `grant` 记录，包含令牌、账号登录名、已授予的权限范围和主机。属于其他主机或载荷无效的记录按未登录处理。`status()` 会向 GitHub 查询账号：令牌被拒绝（HTTP 401 或 403）时删除该记录，网络失败则抛出错误并保留记录，因此离线设备仍保持登录。`logout()` 删除记录，但无法在 GitHub 上吊销令牌。

设备流遵循 GitHub 协议：按 GitHub 指定的间隔等待，收到未附新间隔的 `slow_down` 时增加五秒，并在验证码过期时停止。

<a id="model-experience"></a>
## 模型体验

无，因为 GitHub 登录只保存令牌，不增加模型消息或工具。

#### KV Cache effect

本包不改变模型请求的 token 数量或可复用的前缀。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- **没有用户界面** — 登录目前只能通过服务 API 使用。显示验证码的设置卡片或命令尚未实现。
- **同步引擎尚未实现** — 令牌暂无使用方；分段上传、拉取和加密凭据包将在后续包中提供。
- **经典 OAuth 权限范围** — 设备流无法签发细粒度令牌，因此 `repo` 会授予该账号可访问的所有仓库。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作背景——点击展开</summary>

保存的记录格式（`token`、`login`、`scope`、`host`）为本包私有；新增字段需要读取方兼容旧记录，或明确要求重新登录。令牌是经典 OAuth 令牌，只能存放在凭据存储中，绝不能进入会话日志或被同步的文件。

</details>
