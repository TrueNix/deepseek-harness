---
description: "用于登录 GitHub、预览上传并把会话同步到私有仓库的设置卡片。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-sync

[English](README.md) | 中文

## 概述

这个 Client 插件在[会话同步 Bundle](../session-sync-bundle/README.zh.md)的 Bundle 详情中添加会话同步卡片。卡片与 [`sessionSync` Remote](../session-sync-remote/README.zh.md) 通信：用设备码让所有者登录 GitHub，显示账号、私有仓库和上次同步，并提供预览、同步和自动同步。登录后，它还接收用于加密随会话同步的 API 密钥的口令。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用此包

未登录时，卡片说明会话会未加密地上传到所有者自己的 GitHub 私有仓库，并提供“使用 GitHub 登录”。点击后卡片用大号字体显示设备码，提供在新标签页打开验证地址的“打开 GitHub”链接和“取消”；卡片自行跟随登录进度，GitHub 确认后切换到已登录状态。

已登录时，卡片显示账号、仓库链接、上次同步时间或“尚未同步”，以及最近的错误。“预览上传”向 Host 询问一次上传会发送什么，并显示事件数、会话数和大小。只有预览之后才能开启自动同步：总量旁出现“开启自动同步并上传”按钮，在此之前“自动同步”开关保持禁用。自动同步开启期间，开关用于关闭它。“立即同步”会马上拉取并推送，“退出登录”删除登录并关闭自动同步。一个操作运行期间，所有控件都被禁用。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>维护者细节 — 点击展开</summary>

`observeView` 在每个 Client 插件中只关注一次 `sessionSync.follow`，并把最新视图镜像到快照存储；卡片通过注入的 `useSessionSync` 钩子读取它，存储为空时显示“尚未就绪”。六个动作解包 Remote 结果并抛出其错误，只有视图自身没有 `lastError` 时，卡片才把拒绝显示为通用失败提示。预览总量是已登录部分的本地状态，所以随退出登录消失。卡片注册在 `plugins.bundle.config` 中，键为 `@deepseek-ai/dsh-session-sync-bundle`，`session-sync` 词典覆盖全部八种语言。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为卡片控制的会话上传发生在模型请求之外。

#### KV 缓存影响

没有影响；模型请求、消息和 Session 事件都不变。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 渲染后的卡片尚未在 Desktop 和 Web 构建中、亮暗两种主题下对照检查。Host 的错误消息按原文（英文）与其稳定 `code` 一起显示。

-----

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者细节 — 点击展开</summary>

`tests/settings.client.spec.tsx` 固定卡片的每个状态，`tests/mount.client.spec.ts` 固定注册和挂载后 Remote 替身上的各个动作，`tests/status.client.spec.ts` 固定流镜像。包入口导入生成的 Remote 贡献，它只在构建后存在，所以不计入源码覆盖率；Bundle 的组合测试覆盖 Host 一侧。

</details>
