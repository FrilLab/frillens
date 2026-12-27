<p align="center">
  <img src="public/frillens.svg" alt="FrilLens by FrilLab" width="280">
</p>

<h1 align="center">FrilLens – Image &amp; Asset Downloader</h1>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/jhjcpojifknlphdkfehdmjlbejgfpdkn">Install from the Chrome Web Store</a>
</p>

<p align="center"><strong>Discover. Inspect. Export.</strong><br>See what the web is made of.</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.ko.md">한국어</a> · <a href="README.ja.md">日本語</a>
</p>

<p align="center">
  <a href="docs/ROADMAP.md">Roadmap</a> · <a href="docs/ARCHITECTURE.md">Architecture</a> · <a href="PRIVACY.md">Privacy</a> · <a href="LICENSE">MIT License</a>
</p>

---

FrilLens by [FrilLab](https://github.com/FrilLab) is a local-first browser extension for discovering, inspecting, and exporting authorized web assets. The public product focuses on visual assets and frontend rendering resources through the toolbar Popup and Chrome Side Panel.

FrilLens v1.1.1 improves how 3D models are found, opened, lit, framed and sorted. It supports raster images, SVG, animated images, image sequences, GLB/glTF models, HDR/KTX2 textures, materials, fonts and a read-only page color palette. Availability depends on observed access, format validation, browser support, and existing resource budgets.

## Asset Explorer

- **Images:** Discover observed DOM images, CSS backgrounds, Data/Blob URLs and eligible Resource Timing references; inspect format, dimensions and channels.
- **SVG:** Inspect inline and referenced SVG, including sprites; edit supported source and preview or export sanitized/reconstructed variants.
- **Animated images:** Inspect GIF, WebP, APNG and AVIF frames where Chrome's native ImageDecoder supports them; scrub and save a static PNG snapshot. Original exports preserve animation.
- **3D models:** Inspect GLB/glTF metadata and render eligible models locally, including admitted Meshopt, Draco and embedded Basis textures. Thumbnails and the 3D view share the same local studio lighting. Large models open with step-by-step progress and keep their materials at a reduced texture resolution when needed. Fit the view to the visible meshes, play animations and sort by triangle count. Resolve supported observed same-origin dependencies within explicit budgets.
- **Textures and materials:** Inspect Radiance HDR and supported KTX2 variants, raster channels, mip levels and HDR exposure; preview eligible material groups.
- **Fonts:** Group verified TTF, OTF, WOFF and supported WOFF2 families; preview isolated samples and available variable axes.
- **Colors:** Browse colors applied on the page, including gradients, shadows, SVG and wide-gamut values; filter, sort and search them, copy HEX, RGB or HSL, and export TXT, JSON or CSS variables. Read-only: no CSS editing or stylesheet export.
- **Sequences and 360°:** Group validated static image frames, navigate the sequence, save Current or export selected original frames as ZIP. Only complete regular angular coverage is labeled 360°.
- **Export:** Save validated originals, explicitly consented eligible original URLs, reviewed ZIP archives, Inspector PNG snapshots and static PNG/JPEG/WebP conversions with size and quality controls.

Compatibility depends on access, validation, browser support and resource budgets. Unsupported compression, unavailable bytes and unauthorized dependencies remain limited. Animated re-encoding, arbitrary external dependency recovery and unrestricted network capture are not supported.

## Getting started

[Install FrilLens from the Chrome Web Store](https://chromewebstore.google.com/detail/jhjcpojifknlphdkfehdmjlbejgfpdkn).

1. Open the toolbar Popup or Side Panel on an HTTP(S) tab and turn detection **ON**.
2. ON discovers all supported asset categories. Filter, search or group the discovered assets.
3. Select an asset to inspect its preview, metadata and available export actions.
4. Download verified originals or use a clearly labeled, eligible unverified original download after consent. Use **Export** for supported derived images.
5. Turn detection **OFF** to clear inspection. Cross-origin navigation stops detection; Popup and Side Panel share tab-scoped intent, not unrestricted browsing access.

## Development

Use Node.js 22 (22.22.2+), pnpm 12.21.0 and rustup. The Rust toolchain and WASM target are pinned in `rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
cargo install wasm-bindgen-cli --version "$(node scripts/build-wasm.mjs --version)" --locked
pnpm dev
```

Build with `pnpm build` or `pnpm zip`, then run `pnpm verify:manifest`. Load `.output/chrome-mv3/` via **Load unpacked** in `chrome://extensions`.

Run `pnpm lint`, `pnpm typecheck`, `pnpm verify:architecture`, `pnpm test`, `pnpm rust:fmt`, `pnpm rust:clippy` and `pnpm rust:test`. Dev, build and ZIP run `pnpm wasm:build` automatically. Package verification uses Info-ZIP unzip. Run visual asset Browser QA and security regression checks on the exact candidate. See [asset testing](docs/ASSET_TESTING.md) and [CI maintenance](docs/CI_MAINTENANCE.md).

## Safety and privacy

Inspection is explicitly initiated and tab-scoped. Parsing, decoding, rendering and export run locally; no telemetry or remote executable code. Optional host access requires user approval. Normal inspection reads omit credentials and referrers and reject redirects; browser-managed original downloads have separate semantics. Export only assets you are authorized to use. FrilLens is not a website copier or an access-control bypass tool.

[Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Third-party notices](public/third-party-notices.txt) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Release status

This source targets **v1.1.1**. See [GitHub Releases](https://github.com/FrilLab/frillens/releases) for published versions and the Chrome Web Store listing for the currently available extension. See the [changelog](CHANGELOG.md), [roadmap](docs/ROADMAP.md) and [release process](docs/RELEASE.md) for status.

## License

[MIT](LICENSE). Design follows [FrilLab Design Principles](https://github.com/FrilLab/.github/blob/main/DESIGN.md).
