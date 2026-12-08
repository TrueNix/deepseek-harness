---
description: "启用实验性的会话同步：通过 GitHub 私有仓库同步会话，并提供登录和自动同步的设置卡片。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-session-sync-bundle

[English](README.md) | 中文

## 概述

这个可选 Bundle 通过所有者自己的 GitHub 私有仓库在多台设备之间同步会话。它组合了 [GitHub 登录](../session-sync-github/README.zh.md)、[同步引擎](../session-sync/README.zh.md)、[Remote 控制器](../session-sync-remote/README.zh.md)和[设置卡片](../client-ui-session-sync/README.zh.md)。会话上传时不加密。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

在 **插件** 中开启这个 Bundle；Desktop 应用会为新建的 profile 启用它。Bundle 详情以卡片开头：用 GitHub 登录，预览一次上传会发送什么，然后开启自动同步，或用“立即同步”同步一次。仓库以私有方式创建在已登录账号下，保存登录同一账号的所有设备的会话。

`session-sync-github` 行带有让所有者登录的 OAuth 应用的 `clientId`。`session-sync` 行保持自己的 `autoSync` 定时器关闭，因为定时同步由 `session-sync-remote` 行运行，并保存所有者的选择；它的 `intervalMs`、`pollMs` 和 `accountRefreshMs` 见[控制器 README](../session-sync-remote/README.zh.md)。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节 — 点击展开</summary>

`cordis.patch.yml` 按顺序插入四行：带 OAuth `clientId` 的 `session-sync-github`、带 `autoSync: false` 的 `session-sync`、`session-sync-remote` 和 `ui-session-sync`。包入口在运行时不导出任何内容。Desktop 把这个 Bundle 加入为新安装创建的 profile；已有的 profile 保留自己的 Bundle 列表，其所有者在插件页开启这个 Bundle。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为被组合的插件上传已存储的会话，不进入模型请求。

#### KV 缓存影响

没有影响；模型请求、消息和 Session 事件都不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 会话可能包含代码、文件内容和命令输出，并且未加密地上传，所以任何能访问该 GitHub 账号的人都能读到它们。这个 Bundle 还没有功能预览图，图标也在等待设计师审阅。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节 — 点击展开</summary>

`tests/loader-composition.spec.ts` 把真实的补丁作为 profile 层应用在凭据存储之上，并针对通过 `fetch` 访问的内存 GitHub 运行登录、创建仓库、预览、定时同步和同步。

</details>
