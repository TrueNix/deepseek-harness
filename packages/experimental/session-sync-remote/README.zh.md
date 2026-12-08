---
description: "设置卡片使用的 Remote 控制器：GitHub 登录、上传预览、手动同步和可持久化的会话自动同步。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync-remote

[English](README.md) | 中文

## 概述

`ctx.sessionSyncControl` 提供实验性的 `sessionSync` Remote 命名空间。Client 通过它用设备流让所有者登录 GitHub、预览一次上传会发送什么、发起同步，并开启或关闭自动同步。登录尝试、GitHub 令牌和同步定时器都留在 Host；Client 只读取一份 JSON 视图，从不接触令牌。这个控制器不添加 Session 事件，也不产生模型输入。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

[会话同步 Bundle](../session-sync-bundle/README.zh.md) 在 [GitHub 登录](../session-sync-github/README.zh.md)和[同步引擎](../session-sync/README.zh.md)之后启用这一行，引擎自己的 `autoSync` 保持 `false`。这一行有三个可配置项：`intervalMs`（60000，至少 1000）是定时同步的间隔，`pollMs`（2000，至少 100）是为正在关注的 Client 读取同步状态的间隔，`accountRefreshMs`（60000，至少 1000）是关注中的 Client 再次触发 GitHub 账号检查之前的时长。`autoSync`（`false`）是保存下来的偏好，由 `setAutoSync` 写入本插件的 profile 条目。

`follow(signal)` 在每次变化时推送一份视图：`signedIn`、`account.login`、找到或创建私有仓库后的 `name` 和 `url`、`deviceId`、`running`、`autoSync`、`lastSyncAt`（最近一次拉取和推送中较新的时间）、`lastError`（`code` 和 `message`），以及登录等待确认期间的 `login`（`userCode`、`verificationUri`、`expiresAt`）。`beginLogin()` 请求设备码，把登录尝试保留在 Host，通过 `follow` 发布验证码并返回它；确认在后台等待，再次调用会替换这次尝试。`cancelLogin()` 放弃它。`logout()` 删除已保存的登录并关闭自动同步。`preview()` 在不存储任何内容的前提下规划一次上传，返回 `events`、`bytes`、`commits`，以及将被推送的 `sessions` 数量。`syncNow()` 先拉取再推送。`setAutoSync(enabled)` 保存偏好；开启它要求自上次登录变化以来已完成一次 `preview()`。

操作失败时以 `sessionSync/failed` 拒绝，失败有稳定 `code` 时一并带上；未预览就调用 `setAutoSync(true)` 会以 `sessionSync/preview-required` 拒绝。`setPassphrase(passphrase)` 保存用于加密随会话上传的 API 密钥的口令（第一台设备决定口令，之后的设备必须输入相同口令），`clearPassphrase()` 把它从本设备移除；视图中的 `passphraseSet` 表示本设备是否持有口令，口令从不出现在视图或错误中。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节 — 点击展开</summary>

服务键是 `sessionSyncControl`，因为 `sessionSyncRemote` 已经是仓库存储的名字；传输命名空间是 `sessionSync`。关注者每隔 `pollMs` 读取开销很小的同步状态，并在每次操作后立即被唤醒。GitHub 账号在首次关注时、登录或退出后、以及经过 `accountRefreshMs` 后检查；检查依次执行，失败以 `lastError` 显示，不会隐藏之前的账号。刚登录的账号会触发一次仓库查找，没有仓库时创建私有仓库。

偏好是本插件配置里的易变字段 `autoSync`。`setAutoSync` 用 `ctx.settings.update` 把它写入插件的 profile 条目，settings 服务或条目缺失时失败；随后 `loader/volatile-update` 启动或停止间隔定时器。定时同步在未登录时跳过，运行 `sessionSync.sync()`，不会与上一次叠加，失败留给 `sessionSync.status().lastError`。

先预览的规则在这里强制执行，而不只在卡片中：每次登录变化都会清除标记，`logout()` 在删除登录之前先保存 `autoSync: false`，所以重新登录后，所有者看过预览之前不会上传任何内容。六个方法在 liveshare 查看者分类中都是仅所有者可用。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为控制器的登录和上传发生在模型请求之外。

#### KV 缓存影响

没有影响；模型请求、消息和 Session 事件都不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 会话未加密地上传到所有者的私有仓库，所以任何能访问该 GitHub 账号的人都能读到它们。预览只显示总量，不显示内容。离线时失败的登录检查会在视图中保留之前的账号，并把失败报告为 `lastError`。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节 — 点击展开</summary>

`tests/controller.spec.ts` 用 `sessionSync` 和 `sessionSyncGithub` 的替身覆盖每个方法和定时器。[Bundle 的组合测试](../session-sync-bundle/tests/loader-composition.spec.ts)针对内存中的 GitHub 运行真实的登录、仓库查找、预览、定时同步和同步。

</details>
