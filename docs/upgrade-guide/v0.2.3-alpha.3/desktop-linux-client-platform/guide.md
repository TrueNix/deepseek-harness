---
kind: upgrade-guide
description: "Desktop on Linux now identifies itself to DeepSeek Platform as desktop-linux instead of web or desktop-mac, and the deepseek-account desktopPlatform key accepts linux."
---
# Desktop on Linux identifies itself as desktop-linux

English | [中文](guide.zh.md)

## Change

The `deepseek-account` plugin's `desktopPlatform` key previously accepted only `darwin`, `win32`, or `null`, and the Desktop profile set it to `null` on Linux. Linux Desktop therefore sent `x-client-platform: web` on Host account requests and `x-client-platform: desktop-mac` on the embedded sign-in, Usage, and Top-up pages. `desktopPlatform` now also accepts `linux`, the Desktop profile sets it on Linux, and both paths send `x-client-platform: desktop-linux`. Linux update feed requests, which previously failed before reaching the feed, also send `desktop-linux`. This affects Linux Desktop users and operators of Platform services that read `x-client-platform`.

## Migration

1. Platform operators: accept `x-client-platform: desktop-linux` wherever `desktop-mac` and `desktop-win` are accepted, for example sign-in, analytics, and client allow-lists.
2. Deployments that patch `deepseek-account` with `desktopPlatform: null` on Linux to keep the `web` identity keep working; remove that patch to adopt `desktop-linux`.
3. To confirm, sign in from Linux Desktop and check that Platform request logs show `x-client-platform: desktop-linux`.
