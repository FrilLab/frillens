# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

Frontend rendering resource inspector and developer tools by [FrilLab](https://github.com/FrilLab).

**Status:** early development scaffold, not published on the Chrome Web Store.

FrilLens has a single purpose: inspect and debug frontend rendering resources. Planned capabilities include DOM/CSS, images/SVG, 3D assets, GLSL/WGSL shaders, and WebGL/WebGPU diagnostics. None of these capture capabilities is implemented yet.

## Development

Use Node.js 22 (22.12+) and pnpm 12.21.0.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open Chrome DevTools and select the FrilLens panel. If necessary, load the unpacked build from `.output/chrome-mv3` in chrome://extensions (Developer mode).

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:manifest
pnpm zip
```

Built extension: `.output/chrome-mv3`. The scaffold requests no host or privileged browser permissions and performs no resource capture or remote transmission.

## Scope and privacy

Inspection must be explicitly initiated, limited to the inspected tab, and local by default. Do not collect credentials, bypass access controls/DRM, or redistribute resources without permission. Export is for authorized debugging only. No store approval or compatibility is claimed.

See [Privacy](PRIVACY.md), [Security](SECURITY.md), [Contributing](CONTRIBUTING.md), [Changelog](CHANGELOG.md), and [MIT license](LICENSE). Related: [FrilCraft](https://github.com/FrilLab/frilcraft) and [Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

[Roadmap](docs/ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md)
