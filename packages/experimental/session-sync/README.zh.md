---
description: "会话上传引擎：如何把会话作为不可变的事件分段推送到远端存储、远端布局以及服务 API。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-sync

[English](README.md) | 中文

## 概述

`dsh-session-sync` 按定时器和按需把每个持久会话作为不可变的压缩事件分段上传到远端存储。它还会下载其他设备上传的会话：导入缺失的会话，向落后的会话追加事件，并把已分叉的远端历史作为单独的会话导入。它提供 `ctx.sessionSync`，并需要 `ctx.sessionSyncRemote` 的提供方，例如 `@deepseek-ai/dsh-session-sync-github`。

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

```ts ignore-check
const plan = await ctx.sessionSync.preview()    // dry run: events, bytes, and commits an upload would send; stores nothing
const report = await ctx.sessionSync.syncNow()  // joins a running pass; resolves with the per-session outcomes
const pulled = await ctx.sessionSync.pullNow() // downloads sessions from the remote
const both = await ctx.sessionSync.sync()       // pull, push, then API keys when a passphrase is set; the timer runs this
await ctx.sessionSync.continueHere(id)           // take a session over here, without asking
await ctx.sessionSync.holders()                 // which device holds each synced session
await ctx.sessionSync.credentials.setPassphrase('a passphrase')  // once per device; the first device chooses it
ctx.sessionSync.status()                        // { deviceId, running, lastSuccess?, lastError? }
```

`preview()` 只规划同步而不写入，且从不并入正在运行的上传。`autoSync` 默认关闭，因此仅挂载插件不会上传任何内容。同步失败时抛出提供方的错误，远端持续变化时抛出 `SYNC_REMOTE_CONFLICT`。自动同步从不抛出错误；其失败记录在带稳定 `code` 的 `status().lastError` 中。

<a id="understand-the-implementation"></a>
## 理解实现

每个会话在远端存储中有目录 `sessions/<id>/`，其中 `<id>` 是经 URI 编码的会话 ID，纯点号名称会被转义。目录包含 `manifest.json` 和 `seg-<first>-<last>.jsonl.zst`：前者记录布局版本、写入设备、会话头、事件数以及带每个文件 SHA-256 的分段列表；后者是经 Zstandard 压缩的 JSON Lines 事件文件，事件序号从 `first` 到 `last`。分段从不改写，因此推送只上传超出远端事件数的事件。

一次同步是无状态的：先刷新持久化，列出本地会话，再对每个会话读取远端清单作为游标。自上次成功同步以来持久化版本未变的会话会被跳过。远端事件数减一处的本地事件哈希必须等于清单记录的哈希，或两个事件都是恢复标记（不含继承数据的 `session/end-seed`，设备每次恢复会话都会追加一个，因此仅打开过会话的两台设备只在此处不同）；其他不一致说明远端领先或历史已分叉，该会话会如此报告且不写入。仅含恢复标记的未发送事件不会上传。当远端末尾只有恢复标记，且本地历史在这些标记之前与远端一致时，本地事件会取代该末尾，并缩短容纳它的分段。没有可读清单的目录会使同步停止，而不是被覆盖。分段与清单按每次不超过 `maxCommitBytes` 的提交发出，每次提交通过提供方保持原子，只有同步的所有提交都成功后才更新版本缓存。出现 `SYNC_REMOTE_CONFLICT` 时同步最多重新开始 `conflictRetries` 次。并发的 `syncNow()` 调用与定时器同步共用一次同步。

拉取会列出远端的会话目录，并把每个清单与本地日志比较。本地不存在的会话通过应用的 `sessionData` 和 `agents` 服务导入，因此会像新会话一样被通知；没有这些服务时，该会话的导入以 `SYNC_IMPORT_UNAVAILABLE` 失败。本地日志是远端日志的前缀时，通过持久化追加缺失的事件；其他进程正在写入的会话报告为 `busy`，在下次拉取时重试。本地日志比远端更长且以远端为前缀时为 `ahead`，交给推送处理。当两份日志在同一位置不同时，远端历史会以 ID `<id>-<写入设备 ID 的前 8 个字符>` 导入，两份历史都保留；之后的拉取发现该会话后不再做任何事。带继承前缀的会话、会话头格式版本不同或清单布局版本不同的会话报告为 `unsupported`。在写入任何内容之前，会按记录的哈希和序号检查分段，解压后的分段限制为 256 MiB。

每个清单用 `lease` 记录持有该会话的设备。设备通过为会话推送新事件而成为持有者，`continueHere(id)` 则无需确认直接接管会话：它先让会话与远端保持一致，使设备从最新历史继续，然后把自己记为持有者。领先的设备会上传自己的事件，从而取得租约；与远端一致的设备提交仅更新清单的提交，远端变化时重试。其他进程正在本地写入的会话返回 `busy`；本地与远端历史不同的会话返回 `forked` 及导入的远端历史的 ID，本地历史保持不变。持有者只是记录最后一次继续的设备，并不是锁：没有任何机制阻止两台设备同时写入，此时上述分叉规则会保留两份历史。

API 密钥通过一个加密文件 `credentials/bundle.json` 同步。只包含 `api-key` 记录和凭据提供方保存的引用（为自定义提供商输入的密钥，例如 `ACME_API_KEY`）；授权记录（例如 GitHub 令牌）留在各自的设备上。文件使用由 scrypt 派生的密钥（32 MiB 内存）和 AES-256-GCM 密文，因此仓库中既看不到密钥也看不到其名称。口令作为凭据记录 `session-sync/passphrase` 保存在每台设备上 `ctx.credentials` 所用的存储中；读取方会拒绝要求超过 128 MiB 密钥派生的文件。`credentials.sync()` 会保存文件中有而本设备缺少的密钥，从不覆盖本地密钥或引用，并在并集与文件不同时上传并集，因此两台设备持有同一密钥但值不同时，由最后同步的设备决定共享值。口令错误时文件保持不变。`sync()` 中的密钥同步失败会出现在 `status().lastError` 中，不会使会话同步失败。

设备 ID 是凭据记录 `session-sync/device-id`，首次使用时创建，因此每个安装无需配置即可在清单中标明自己。

<a id="model-experience"></a>
## 模型体验

无，因为会话上传只读取会话日志，不增加模型消息或工具。

#### KV Cache effect

本包不改变模型请求的 token 或可复用前缀。

## 已知限制与延后事项

<a id="known-limitations-and-deferred-work"></a>

- **持有者不是锁** — 两台设备在同步前都继续同一会话时会分叉，各自把对方的历史作为单独的会话接收；本地已分叉的历史不会以分叉 ID 上传。
- **没有自动触发** — `continueHere` 是一个服务调用；应用必须在用户于本设备打开会话时调用它。
- **不拉取继承会话** — 带继承前缀的 fork 会话报告为 `unsupported`。
- **不附加到工作区** — 导入的会话不会被加入工作区。
- **仅同步由应用保存的密钥** — 从环境变量或 dotenv 文件读取的密钥不由凭据提供方保存，因此不会同步；设置中的提供商配置也不会同步，因此收到密钥的设备仍需要提供商条目；密钥的删除不会传播；口令也没有操作系统钥匙串支持。
- **会话未脱敏上传** — 事件按存储原样离开设备；脱敏与分段加密开关尚未实现。
- **预览仅供参考** — `preview()` 只报告某一时刻的大小，并不会让首次上传等待用户阅读；登录界面必须在启用 `autoSync` 之前调用它。
- **提交按顺序进行** — 一次同步每次只提交一批，积压很大时较慢。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景 — 点击展开</summary>

只有旧读取方可能误读新清单时才更改 `SYNC_LAYOUT_VERSION`；读取方必须拒绝版本不同的清单。事件哈希是事件规范化 JSON（键排序）的 SHA-256，因此在各设备间稳定且与 JSON 键顺序无关。远端存储是一个服务定义：引擎拥有布局，提供方只负责搬运字节。

</details>
