---
kind: upgrade-guide
description: "Linux 上的 Desktop 现在向 DeepSeek Platform 标识为 desktop-linux，而不再是 web 或 desktop-mac；deepseek-account 的 desktopPlatform 键接受 linux。"
---
# Linux 上的 Desktop 标识为 desktop-linux

[English](guide.md) | 中文

## 变更

`deepseek-account` 插件的 `desktopPlatform` 键此前只接受 `darwin`、`win32` 或 `null`，Desktop profile 在 Linux 上将其设为 `null`。因此 Linux Desktop 在 Host 账户请求中发送 `x-client-platform: web`，在内嵌的登录、用量和充值页面中发送 `x-client-platform: desktop-mac`。现在 `desktopPlatform` 也接受 `linux`，Desktop profile 在 Linux 上设置该值，两条路径都发送 `x-client-platform: desktop-linux`。此前在到达 feed 前就失败的 Linux 更新 feed 请求现在也发送 `desktop-linux`。受影响的是 Linux Desktop 用户，以及读取 `x-client-platform` 的 Platform 服务运营方。

## 迁移

1. Platform 运营方：在所有接受 `desktop-mac` 和 `desktop-win` 的地方同样接受 `x-client-platform: desktop-linux`，例如登录、统计分析和客户端允许列表。
2. 在 Linux 上为 `deepseek-account` 打补丁设置 `desktopPlatform: null` 以保留 `web` 标识的部署仍可工作；删除该补丁即可改用 `desktop-linux`。
3. 验证方法：在 Linux Desktop 上登录，确认 Platform 请求日志显示 `x-client-platform: desktop-linux`。
