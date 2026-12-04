# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

Frontend rendering resource inspector and developer tools by [FrilLab](https://github.com/FrilLab).

**Status:** early Asset Explorer development, not published on the Chrome Web Store.

FrilLens has a single purpose: inspect and debug frontend rendering resources. Asset Explorer inspects PNG, JPEG, WebP, AVIF, GIF, APNG, BMP, ICO, SVG and supported ordinary video resources in the inspected tab. It discovers DOM and CSS references alongside recorded responses. DevTools also provides model, element, motion, shader, and GPU diagnostics.

## Development

Use Node.js 22 (22.22.2+), pnpm 12.21.0, and rustup. The pinned toolchain and WASM target are in `rust-toolchain.toml`.

```sh
pnpm install --frozen-lockfile
cargo install wasm-bindgen-cli --version "$(node scripts/build-wasm.mjs --version)" --locked
pnpm dev
```

FrilLens provides two modes:
- **Quick Mode (Toolbar Popup and Side Panel):** open either layout and press **ON** to inspect DOM images, CSS backgrounds, inline SVG, Data URLs, and same-origin Blob URLs on the active HTTP/HTTPS tab using `activeTab` and `scripting`. Observed images can preview with browser-native rendering. Source inspection and validated exports require a separate bounded read.
- **Advanced Mode (Chrome DevTools):** open Chrome DevTools (`Cmd+Option+I` on macOS, `Ctrl+Shift+I` on Windows/Linux) and select **FrilLens** (checking the overflow menu if hidden) for full network response Asset Explorer, 3D/Texture metadata, Element Inspector, Motion Inspector, Shader Inspector, and GPU Inspector.

If necessary, load the unpacked build from `.output/chrome-mv3` in `chrome://extensions` (Developer mode).

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm rust:fmt
pnpm rust:clippy
pnpm rust:test
pnpm wasm:build
pnpm build
pnpm verify:manifest
pnpm zip
pnpm test:processing
pnpm test:e2e
```

Dev, build, and ZIP generate and package the local core automatically. The focused Chromium suite requires Playwright Chromium, FFmpeg with libx264, and `unzip`.

Built extension: `.output/chrome-mv3`. The extension uses `activeTab`, `downloads`, `scripting`, `sidePanel` and `storage` (optional HTTP(S) host access only; no `debugger` or manifest content scripts) and performs no telemetry or upload of inspected data. Popup preview reads may issue bounded image requests as described below.

## Scope and privacy

Inspection must be explicitly initiated, limited to the inspected tab, and local by default. Do not collect credentials, bypass access controls/DRM, or redistribute resources without permission. Export is for authorized debugging only. No store approval or compatibility is claimed.

See [Privacy](PRIVACY.md), [Security](SECURITY.md), [Contributing](CONTRIBUTING.md), [Changelog](CHANGELOG.md), and [MIT license](LICENSE). Related: [FrilCraft](https://github.com/FrilLab/frilcraft) and [Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

[Roadmap](docs/ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md)

## Asset Explorer

1. Open Chrome DevTools, select FrilLens and press **Start**. Reload without cache if you need a fresh network recording.
2. Select an asset to view its preview and available source. Source reads prefer exact current-document HAR responses and loaded resources. A native image preview can work even when Chrome does not expose the recorded bytes.
3. Use **Download** to save validated bytes. If applicable, use **Download original (unverified)** to ask Chrome to download an observed HTTP(S) image directly. Chrome can use browser-managed cookies, redirects, and download preferences. A requested download can still fail or be interrupted.
4. Press **Stop** to clear the session. A same-origin reload resumes inspection within the original ten-minute window. Cross-origin navigation ends the session.

Discovery scans up to 3,000 elements across the document, open Shadow DOM and accessible same-origin frames. It includes image and picture sources, video sources and posters, CSS image properties, inline SVG and SVG references, and image Resource Timing. It retains distinct query URLs while excluding queries from filenames. Closed shadow roots, cross-origin frames and Canvas/GPU-generated pixels are outside discovery coverage.

Supported raster exports preserve original animated bytes. SVG is rendered in browser image mode. Safe SVGs preserve their original bytes where available. Recoverable SVGs remove unsafe content and are independently audited before preview or validated export. Modified files use explicit sanitized or reconstructed SVG labels. The PNG snapshot action is explicit and produces a static image. Cross-document sprite dependencies are never fetched to reconstruct a file.

Selected ordinary media can use a native preview. Validated export accepts supported complete bodies up to 32 MiB after structure and browser metadata checks. For selected ordinary MP4, MOV, M4A, PCM/float WAV, and MPEG Layer III MP3 in Quick Mode, FrilLens can inspect same-origin responses and observed same-origin Blobs through end of stream with bounded chunks. The detail reports supported container structure. **Save structure-checked file** writes the exact inspected stream to a user-selected file where Chrome supports the picker. Quick Mode can carry the selection to the Side Panel if the Popup needs a supported picker or the job is expected to outlast it. The consented original download remains available for eligible URLs. Streaming manifests, MediaSource, live streams and protected media have metadata-only coverage.

Design follows [FrilLab Design Principles](https://github.com/FrilLab/.github/blob/main/DESIGN.md): neutral light/dark surfaces, functional minimalism, shadcn/ui primitives and contextual controls.

**Download (ZIP)** supports a user-selected file with up to 1 GiB of input where Chrome provides a working file picker. Eligible large media streams through container validation into the pending archive, including streams whose length is absent from the response. A failed streamed entry aborts the archive. The bounded fallback uses 25 MiB ZIP parts.

Quick Mode can inspect selected same-origin models, native texture formats, and fonts observed in the active document. Observed same-origin GLB files up to 256 MiB can show layout and JSON metadata using stable ranges or JSON-prefix metadata using a sequential read. Both Quick Mode layouts render admitted models, including explicitly loaded website GLB up to 28 MiB. DevTools also accepts local GLB up to 32 MiB under decoded resource budgets and resolves bounded external glTF dependencies from its existing records. Supported preview extensions include Meshopt with bounded buffer views and selected glTF materials. Texture previews include raster channels, Radiance HDR exposure, and uncompressed RGBA8 KTX2 mip levels. TTF, OTF, WOFF, and supported WOFF2 fonts provide an isolated sample with available variable axes.

See [release checklist and store listing drafts](docs/RELEASE.md).

## Inspector Modules (v1.0 RC)

- **Asset Explorer & Quick Mode:** Data URL and observed same-document Blob image support, bounded multi-select ZIP export (200 entries / 25 MiB per part, per-file failure reporting), pre-decode dimension guards (`16,384` px / `40 MP`), APNG/GIF multi-frame detection, KTX2/HDR payload validation (`validated_payload` vs `header_only` vs `truncated`, metadata-only without GPU decompression), and GLB/glTF structural integrity + recorded dependency resolution (`16 MiB` model limit; embedded PNG/JPEG/WebP/KTX2 extraction; safe nested ZIP packaging when all recorded dependencies validate complete).
- **Element Inspector:** explicit `$0` inspection via Chrome Elements, computed CSS (including `aspect-ratio`, `object-fit`, `filter`, `backdrop-filter`, `mix-blend-mode`, `mask-*`), custom properties, parent inherited styles, `@layer`/`@container`/`@import`/nested matching declarations, synthetic pseudo-element `content`, `!important` preservation, HTML/CSS reconstruction, copy/save controls, and validated static SVG source.
- **Motion Inspector:** read-only CSS animations, transitions (selected subtree & document), duplicate/multi-offset `@keyframes` with per-keyframe easing, Web Animations API timing (`playbackRate`, scroll/view `timelineType`), SVG timeline & cubic-bezier easing curve visualization, and reduced-motion status. Third-party GSAP / `requestAnimationFrame` / Three.js timelines are intentionally excluded unless explicitly integrated via a reviewed read-only adapter.
- **Shader Inspector:** GLSL ES (1.00 / 3.00) & WGSL (including multi-stage modules and stripped comments/preprocessor directives) from recorded network responses, `<script>` shader tags, and a transactional, token-owned, reversible 2-minute runtime hook (`shaderSource` / `createShaderModule`) with automatic polling and compilation status observation. Plain-text display only; never executed.
- **GPU Inspector:** read-only `<canvas>` & Canvas 2D / WebGL / WebGL2 / WebGPU capability inspection, measured main-thread rAF cadence, transactional opt-in 15s / 120-frame draw/indirect/instanced/compute counter capture with live polling, context-loss tracking, and JSON diagnostic export.

Run `pnpm fixture` for manual exploration or `pnpm test:e2e` for the automated [Chromium & DevTools E2E suite](docs/ASSET_TESTING.md).

### Visual Quick Mode

Open the toolbar popup and switch **ON**. Visible observed images can use lazy native previews. Select one for the detail preview, source read, or download. When recorded bytes and an existing host grant are unavailable, selected external image URLs are read with normal credentialless CORS. Extensionless URLs remain candidates until content confirms a format.

The selection checkbox selects visible eligible assets or clears the selection. Changing the asset filter or search clears selection and detail preview. **Download** validates the selected entries and exports bounded ZIP parts. Use a file destination for eligible larger selections or choose bounded ZIP parts where applicable.

Inline SVG sprites are split into standalone icons where needed, and document-dependent references, computed styles, `currentColor`, CSS variables, and bounded linear WAAPI animations are reconstructed while keeping original captured markup separately inspectable. Ordinary standalone SVGs render natively without unnecessary reconstruction. External sprite URLs are never fetched automatically.

Quick Mode ON survives closing the popup and same-origin reloads while the activeTab grant remains valid. A bounded isolated observer collects image URL metadata only, not response bodies, for a 30-minute document window. Reopen or Refresh to renew; OFF and cross-origin navigation stop detection. Current CSS backgrounds and inline SVG are rescanned on opening and after same-origin reload. DevTools should be open before the page loads. Asset Explorer retains ON on same-origin reload within the original ten-minute session; cross-origin navigation stops it. If an observed image HAR body is missing, it tries an exact URL match in the inspected page resource list via getResources/getContent, without replaying network requests. Missing or ambiguous resources remain unavailable. Popup background URL observation cannot itself recover response bodies.

The single **Reload without cache** icon bypasses the HTTP cache and keeps existing ON/OFF intent. Website storage and sign-in are preserved. The panel icon opens the shared Quick Mode in the browser side panel (Chrome 116+). The question-mark tooltip uses the OS-specific DevTools shortcut. Chrome DevTools must be opened manually.

Quick Mode prefers recorded image responses from an already open Chrome DevTools window via a local tab-scoped bridge. A selected observed external DOM image blocked by page CORS may request optional host access; a previously approved grant is reused before falling back to page CORS. Reads omit credentials and referrers and stop at redirects. The observed redirect destination can be inspected independently when available. Permissions can be removed in Chrome extension settings. No debugger or required host permissions, no automatic DevTools opening.

Quick Mode native image previews do not require readable source bytes. Explicit Download original (unverified) asks Chrome to save a discovered HTTP(S) image URL independently of CORS; browser cookies/redirects may apply. Validated downloads and ZIP still use bounded image/SVG validation. No required host access.

Popup and Side Panel reuse the same Quick Mode component and tab/origin detection intent; each view owns its temporary read cache. The Side Panel follows the active tab in its browser window, clears stale results on tab changes and restores only existing opt-in. Turn ON in either view. When the current URL is hidden without activeTab or an existing host grant, ON may request optional HTTP(S) all-sites access after disclosure; Chrome may retain the grant. Denial leaves detection OFF. Existing access is reused and only explicitly enabled tabs are inspected. No automatic grant or cross-origin activation.
