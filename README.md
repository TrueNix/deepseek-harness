# DeepSeek Harness

English | [中文](README.zh.md)

DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Developer preview

DeepSeek Harness is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from `npm`

Install `Node.js`, then run:

```sh
npx @deepseek-ai/dsh web
```

The command starts the Web UI at `http://127.0.0.1:3080` by default and opens it in the default browser for a local launch. An SSH launch only prints the host URL because the SSH client or editor owns the local forwarded address. Pass `--no-open` to run the server without opening a browser. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

## Community and support

- Submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Linux desktop (this fork)

This fork publishes an unsigned Linux x64 AppImage with a GitHub-hosted update
channel. The packaged app checks
`https://github.com/TrueNix/deepseek-harness/releases/latest/download/stable-linux.yml`
and self-updates from GitHub Releases.

- Install: download the newest `deepseek-harness-*-linux-x64-unsigned.AppImage`
  from [Releases](https://github.com/TrueNix/deepseek-harness/releases/latest),
  `chmod +x` it, and run it (or `--appimage-extract-and-run` without FUSE).
- Build + publish: tag `v*` or dispatch the `Desktop Linux Release (AppImage)`
  workflow; the build embeds the feed URL, verifies it, and uploads the
  AppImage and `stable-linux.yml` as release assets.
- macOS (Apple Silicon): the `Desktop macOS Release (DMG)` workflow attaches an
  unsigned, ad-hoc-signed `deepseek-harness-*-mac-arm64-unsigned.dmg` to the same
  release. It has no auto-update; download the newest DMG to upgrade. On first
  launch, right-click the app and choose Open, or run
  `xattr -cr /Applications/DeepSeek\ Harness.app` to clear the quarantine flag.
- Packaging port based on [discussion #14097](https://github.com/deepseek-ai/deepseek-harness/discussions/14097)
  by cs-ai-li. Builds are unsigned; verify them yourself.

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
