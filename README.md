# FrilLens – Image & Asset Downloader

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

Discover, inspect, and export authorized webpage assets with FrilLens by [FrilLab](https://github.com/FrilLab) — **Discover. Inspect. Export.**

The public release is scoped to the toolbar Popup and Chrome Side Panel. Both run the same Quick Mode Asset Explorer on the active tab. FrilLens is a lightweight asset discovery, inspection, and export tool—not a general image editor, video editor, or website copier. FrilLens has yet to be published on the Chrome Web Store.

## Development

Use Node.js 22 (22.22.2+), pnpm 12.21.0, and rustup. The pinned toolchain and WASM target are in `rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
cargo install wasm-bindgen-cli --version "$(node scripts/build-wasm.mjs --version)" --locked
pnpm dev
```

| Build | Development | Package and verify | Unpacked output |
| --- | --- | --- | --- |
| Quick (default public release) | `pnpm dev` | `pnpm build`, `pnpm zip`, `pnpm verify:manifest` | `.output/chrome-mv3/` |
| Full (internal) | `pnpm dev:full` | `pnpm build:full`, `pnpm zip:full`, `pnpm verify:manifest:full` | `.output/full/chrome-mv3/` |

Load the production unpacked directory using **Load unpacked** in `chrome://extensions`. The DevTools implementation remains in this repository, alongside one set of shared processing and rendering engines. Install Full and reopen Chrome DevTools to restore its panel, Asset Explorer, Element, Motion, Shader and GPU inspectors, and recorded-resource bridge. There is no separate published DevTools extension.

Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm rust:fmt`, `pnpm rust:clippy` and `pnpm rust:test`. Dev, build and ZIP run `pnpm wasm:build` automatically. Package verification uses Info-ZIP `unzip`. Run `pnpm test:e2e` for Quick, `pnpm test:e2e:full` for Full, and `pnpm test:processing` for the Quick Worker and large-file fixtures. See [browser setup and acceptance](docs/ASSET_TESTING.md).

The extension uses `activeTab`, `downloads`, `scripting`, `sidePanel` and `storage`. Host access stays optional. Both packages use the same local script and WASM policy.

## Scope and privacy

Inspection must be explicitly initiated, limited to the inspected tab, and local by default. Do not collect credentials, bypass access controls/DRM, or redistribute resources without permission. Export is for authorized debugging only. No store approval or compatibility is claimed.

See [Privacy](PRIVACY.md), [Security](SECURITY.md), [Contributing](CONTRIBUTING.md), [Changelog](CHANGELOG.md), and [MIT license](LICENSE). Related: [FrilCraft](https://github.com/FrilLab/frilcraft) and [Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

[Roadmap](docs/ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md)

## Video Downloader

Download permitted progressive media in its original format and supported unencrypted HLS/DASH streams as MP4 or M4A. Preview compatible streams, select available variants and tracks, and record supported live HLS. Unsupported track layouts fail explicitly; encrypted streams, DRM and restricted platforms are not supported. All processing stays local.

## Asset Explorer

- **Detect**: Discover observed images, animated images (GIF, WebP, APNG, AVIF), inline and referenced SVG, video, audio, fonts, supported 3D models (GLB/glTF, including observed same-origin Blobs), and textures (HDR, KTX2) up to the per-session 200-asset discovery cap.
- **Organize**: Filter by category (including **Animated** and **Sequences**), search, group verified font families, group validated image sequences with 360° rotation previews, and multi-select for batch review.
- **Inspect**: View asset metadata, RGB/alpha channel projections, paused-by-default animated frame playback and scrubbing (GIF, WebP, APNG, AVIF where supported by Chrome's native `ImageDecoder`), isolated font previews, local 3D model rendering (including Meshopt, Draco, and embedded ETC1S/UASTC KTX2), and texture mip/HDR exposure controls.
- **Export**: Download validated original bytes, explicitly consented original HTTP(S) URLs, individual **Current** collection members (font families and sequences), reviewed partial or full **ZIP** archives, Inspector **PNG** snapshots, and lightweight static raster **Export** (PNG, JPEG, WebP with resize, aspect-ratio lock, and quality controls). Animated re-encoding and arbitrary external model dependency recovery are not supported.

1. Open the toolbar Popup or Side Panel and press **ON** for the active HTTP(S) tab.
2. Select an asset for its preview, metadata and available export options. Use **Refresh** to rescan the page or **Reload without cache** to reload it while preserving same-origin detection intent.
3. Use **Download** for validated bytes or **Download original (unverified)** for eligible observed HTTP(S) URLs. Chrome can apply browser-managed cookies, redirects and download preferences to original downloads.
4. Switch **OFF** to clear the inspection. Cross-origin navigation stops it. Popup and Side Panel share detection intent and each owns its view state and byte cache.

Quick discovers resources observed by the active page. HAR-only resources, recorded response bodies and recorded glTF dependencies require the internal Full build. Observable assets still follow their existing bounded CORS, same-origin or authorized extension read policies.

Discovery scans up to 3,000 elements across the document, open Shadow DOM and accessible same-origin frames. It includes image and picture sources, video sources and posters, CSS image properties, inline SVG and SVG references, and image Resource Timing. It retains distinct query URLs while excluding queries from filenames. Closed shadow roots, cross-origin frames and Canvas/GPU-generated pixels are outside discovery coverage.

Supported raster exports preserve original animated bytes. SVG is rendered in browser image mode. Safe SVGs preserve their original bytes where available. Recoverable SVGs remove unsafe content and are independently audited before preview or validated export. Modified files use explicit sanitized or reconstructed SVG labels. The PNG snapshot action is explicit and produces a static image. Cross-document sprite dependencies are never fetched to reconstruct a file.

Selected ordinary media can use a native preview. Validated export accepts supported complete bodies up to 32 MiB after structure and browser metadata checks. For selected ordinary MP4, MOV, M4A, PCM/float WAV, and MPEG Layer III MP3 in Quick Mode, FrilLens can inspect same-origin responses and observed same-origin Blobs through end of stream with bounded chunks. The detail reports supported container structure. **Save structure-checked file** writes the exact inspected stream to a user-selected file where Chrome supports the picker. Quick Mode can carry the selection to the Side Panel if the Popup needs a supported picker or the job is expected to outlast it. The consented original download remains available for eligible URLs. For authorized, unencrypted HLS (MPEG-TS / fMP4) and DASH (fMP4 VOD) manifests observed on the active tab, Quick Mode supports variant and audio track inspection, MSE streaming preview, Worker-offloaded incremental TS→fMP4 and dual-track fMP4 A/V muxing (with transient operation-scoped OPFS staging when a user-selected file handle is not used), and user-initiated live HLS recording. DRM/EME-protected, encrypted, and restricted-platform media remain blocked at the service/download layer.

Design follows [FrilLab Design Principles](https://github.com/FrilLab/.github/blob/main/DESIGN.md): neutral light/dark surfaces, functional minimalism, shadcn/ui primitives and contextual controls.

**Download (ZIP)** supports a user-selected file with up to 1 GiB of input where Chrome provides a working file picker. Eligible large media streams through container validation into the pending archive, including streams whose length is absent from the response. A failed streamed entry aborts the archive. The bounded fallback uses 25 MiB ZIP parts.

Quick Mode can inspect selected same-origin models, native texture formats, and fonts observed in the active document. Observed same-origin GLB files up to 256 MiB can show layout and JSON metadata using stable ranges or JSON-prefix metadata using a sequential read. Both Quick Mode layouts render admitted models, including explicitly loaded website GLB up to 28 MiB and observed same-origin Blob models. Supported preview extensions include Meshopt, locally packaged Draco (`KHR_draco_mesh_compression`), and embedded ETC1S/UASTC Basis textures (`KHR_texture_basisu`) with bounded buffer and pixel limits. Texture previews include raster channels, Radiance HDR exposure, uncompressed RGBA8 KTX2 mip levels, and supported standalone ETC1S/UASTC KTX2. TTF, OTF, WOFF, and supported WOFF2 fonts provide an isolated sample with available variable axes.

Popup and Side Panel can generate local static thumbnails for visible eligible GLB, self-contained glTF (including admitted Meshopt, Draco, and embedded Basis textures), Radiance HDR, uncompressed 2D RGBA8 and supported ETC1S/UASTC KTX2, and supported fonts. Complete-body buffer limits (`5 MiB` raster/font/SVG, `16 MiB` model/HDR/KTX2, `32 MiB` ordinary media) select bounded processing strategies—including Rust/WASM streaming validation for `> 5 MiB` rasters, selective Range/prefix reads for large GLBs, and bounded same-origin external `.gltf` dependency resolution—rather than blanket-rejecting larger files. Unsupported compression, unavailable bytes and unauthorized cross-origin model dependencies keep the format placeholder while preserving eligible original downloads.

**Sequences** groups observed static PNG, JPEG and WebP frames after validation. Matching filenames, original dimensions and source variants are required. Browse frames with drag, keyboard or the slider, download the **Current** validated frame, or select individual frames for a reviewed sequence **ZIP**. Only explicit angular patterns with complete, regular coverage show 360°. Partial and inferred groups retain their observed frame order. Originals remain under **All** and **Images**, and exports use revalidated original bytes.

See [release checklist and store listing drafts](docs/RELEASE.md).

### Access and previews

Visible observed images can use browser-native previews when readable source bytes are unavailable. The explicit original download follows Chrome’s download policy. Validated individual downloads and ZIP require locally checked bytes. Inline SVG reconstruction remains bounded and never fetches external sprite references.

If Chrome hides the active tab URL, pressing **ON** can request the declared optional HTTP(S) site patterns after disclosure. If an observed external image read fails, a separate button can request access to that image’s site. Normal reads omit credentials and referrers and reject redirects. Closing the Popup releases previews while the opted-in document retains bounded URL metadata. Same-origin reload can resume observation. The Side Panel follows the active tab and restores only that tab’s existing intent.
