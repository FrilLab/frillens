# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

Frontend rendering resource inspector and developer tools by [FrilLab](https://github.com/FrilLab).

**Status:** early Asset Explorer development, not published on the Chrome Web Store.

FrilLens has a single purpose: inspect and debug frontend rendering resources. Asset Explorer inspects network-loaded PNG, JPEG, WebP, AVIF, GIF and SVG resources in the active DevTools tab. DOM/CSS, 3D assets, motion, GLSL/WGSL and GPU diagnostics are planned.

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

Built extension: `.output/chrome-mv3`. The extension requests no host or debugger permissions and performs no remote transmission.

## Scope and privacy

Inspection must be explicitly initiated, limited to the inspected tab, and local by default. Do not collect credentials, bypass access controls/DRM, or redistribute resources without permission. Export is for authorized debugging only. No store approval or compatibility is claimed.

See [Privacy](PRIVACY.md), [Security](SECURITY.md), [Contributing](CONTRIBUTING.md), [Changelog](CHANGELOG.md), and [MIT license](LICENSE). Related: [FrilCraft](https://github.com/FrilLab/frilcraft) and [Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

[Roadmap](docs/ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md)

## Asset Explorer

1. Open Chrome DevTools before loading the inspected page (reload if needed).
2. Select FrilLens and press Start. Search and filter the current document's recorded image requests.
3. Select an asset to request its cached response body from DevTools, preview it and download it if authorized. No request is replayed.
4. Stop to clear all session data. Navigation and a 10-minute timeout also stop inspection.

The initial implementation is network-only: inline SVG, data/blob URLs, Canvas and GPU-generated images are not included. Preview is limited to known-size bodies up to 5 MiB and a conservative static SVG subset (512 KiB). A maximum of 200 unique resource URLs is retained in memory. Unknown, inaccessible, partial, oversized and unsupported resources cannot be exported. Asset names omit query strings. Chrome may not retain every response body.

Design follows [FrilLab Design Principles](https://github.com/FrilLab/.github/blob/main/DESIGN.md): neutral light/dark surfaces, functional minimalism, shadcn/ui primitives and contextual controls.
