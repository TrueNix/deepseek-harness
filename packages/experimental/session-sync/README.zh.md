---
description: "会话上传引擎：如何把会话作为不可变的事件分段推送到远端存储、远端布局以及服务 API。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync

[English](README.md) | 中文

## 概述

`dsh-session-sync` 按定时器和按需把每个持久会话作为不可变的压缩事件分段上传到远端存储。它提供 `ctx.sessionSync`，并需要 `ctx.sessionSyncRemote` 的提供方，例如 `@deepseek-ai/dsh-session-sync-github`。本包只负责推送端：从不下载或修改本地会话。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延后事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 `sessionPersistence`、远端提供方和凭据存储之后挂载本插件：

```yaml
- name: '@deepseek-ai/dsh-session-sync'
  config:
    autoSync: true
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `autoSync` | `false` | 插件挂载期间每隔 `intervalMs` 运行一次同步 |
| `intervalMs` | `60000` | 两次自动同步之间的毫秒数 |
| `maxSegmentEvents` | `2000` | 一个分段文件最多包含的事件数 |
| `maxCommitBytes` | `20971520` | 一次远端提交最多包含的分段字节数 |
| `conflictRetries` | `3` | 远端在同步期间发生变化后重新开始的次数 |

```ts
const plan = await ctx.sessionSync.preview()    // dry run: events, bytes, and commits an upload would send; stores nothing
const report = await ctx.sessionSync.syncNow()  // joins a running pass; resolves with the per-session outcomes
ctx.sessionSync.status()                        // { deviceId, running, lastSuccess?, lastError? }
```

`preview()` 只规划同步而不写入，且从不并入正在运行的上传。`autoSync` 默认关闭，因此仅挂载插件不会上传任何内容。同步失败时抛出提供方的错误，远端持续变化时抛出 `SYNC_REMOTE_CONFLICT`。自动同步从不抛出错误；其失败记录在带稳定 `code` 的 `status().lastError` 中。

<a id="understand-the-implementation"></a>
## 理解实现

每个会话在远端存储中有目录 `sessions/<id>/`，其中 `<id>` 是经 URI 编码的会话 ID，纯点号名称会被转义。目录包含 `manifest.json` 和 `seg-<first>-<last>.jsonl.zst`：前者记录布局版本、写入设备、会话头、事件数以及带每个文件 SHA-256 的分段列表；后者是经 Zstandard 压缩的 JSON Lines 事件文件，事件序号从 `first` 到 `last`。分段从不改写，因此推送只上传超出远端事件数的事件。

一次同步是无状态的：先刷新持久化，列出本地会话，再对每个会话读取远端清单作为游标。自上次成功同步以来持久化版本未变的会话会被跳过。远端事件数减一处的本地事件哈希必须等于清单记录的哈希；不一致说明远端领先或历史已分叉，该会话会如此报告且不写入。没有可读清单的目录会使同步停止，而不是被覆盖。分段与清单按每次不超过 `maxCommitBytes` 的提交发出，每次提交通过提供方保持原子，只有同步的所有提交都成功后才更新版本缓存。出现 `SYNC_REMOTE_CONFLICT` 时同步最多重新开始 `conflictRetries` 次。并发的 `syncNow()` 调用与定时器同步共用一次同步。

设备 ID 是凭据记录 `session-sync/device-id`，首次使用时创建，因此每个安装无需配置即可在清单中标明自己。

<a id="model-experience"></a>
## 模型体验

无，因为会话上传只读取会话日志，不增加模型消息或工具。

#### KV Cache effect

本包不改变模型请求的 token 或可复用前缀。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- **仅推送** — 将会话拉取到其他设备、租约接管以及分叉历史的 fork 导入尚未实现。
- **会话未脱敏上传** — 事件按存储原样离开设备；脱敏与分段加密开关尚未实现。
- **预览仅供参考** — `preview()` 只报告某一时刻的大小，并不会让首次上传等待用户阅读；登录界面必须在启用 `autoSync` 之前调用它。
- **提交按顺序进行** — 一次同步每次只提交一批，积压很大时较慢。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景 — 点击展开</summary>

只有旧读取方可能误读新清单时才更改 `SYNC_LAYOUT_VERSION`；读取方必须拒绝版本不同的清单。事件哈希是事件规范化 JSON（键排序）的 SHA-256，因此在各设备间稳定且与 JSON 键顺序无关。远端存储是一个服务定义：引擎拥有布局，提供方只负责搬运字节。

</details>
