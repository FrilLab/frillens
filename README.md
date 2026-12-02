# FrilLens

[English](README.md) · [한국어](README.ko.md) · [日本語](README.ja.md)

Frontend rendering resource inspector and developer tools by [FrilLab](https://github.com/FrilLab).

**Status:** early Asset Explorer development, not published on the Chrome Web Store.

FrilLens has a single purpose: inspect and debug frontend rendering resources. Asset Explorer inspects network-loaded PNG, JPEG, WebP, AVIF, GIF and SVG resources, DOM image references, computed CSS backgrounds and supported static inline SVG in the active DevTools tab. DOM/CSS, 3D assets, motion, GLSL/WGSL and GPU diagnostics are planned.

## Development

Use Node.js 22 (22.12+) and pnpm 12.21.0.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

FrilLens provides two modes:
- **Quick Mode (Toolbar Popup):** click the toolbar icon and press **ON** to inspect DOM images, CSS backgrounds, inline SVG, Data URLs, and same-origin Blob URLs on the active HTTP/HTTPS tab using `activeTab` and `scripting` (unauthenticated same-origin preview reads; external previews require explicit ON and ordinary CORS).
- **Advanced Mode (Chrome DevTools):** open Chrome DevTools (`Cmd+Option+I` on macOS, `Ctrl+Shift+I` on Windows/Linux) and select **FrilLens** (checking the overflow menu if hidden) for full network response Asset Explorer, 3D/Texture metadata, Element Inspector, Motion Inspector, Shader Inspector, and GPU Inspector.

If necessary, load the unpacked build from `.output/chrome-mv3` in `chrome://extensions` (Developer mode).

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm verify:manifest
pnpm zip
pnpm test:e2e
```

Built extension: `.output/chrome-mv3`. The extension uses `activeTab`, `downloads`, `scripting`, `sidePanel` and `storage` (optional HTTP(S) host access only; no `debugger` or manifest content scripts) and performs no telemetry or upload of inspected data. Popup preview reads may issue bounded image requests as described below.

## Scope and privacy

Inspection must be explicitly initiated, limited to the inspected tab, and local by default. Do not collect credentials, bypass access controls/DRM, or redistribute resources without permission. Export is for authorized debugging only. No store approval or compatibility is claimed.

See [Privacy](PRIVACY.md), [Security](SECURITY.md), [Contributing](CONTRIBUTING.md), [Changelog](CHANGELOG.md), and [MIT license](LICENSE). Related: [FrilCraft](https://github.com/FrilLab/frilcraft) and [Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

[Roadmap](docs/ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md)

## Asset Explorer

1. Open Chrome DevTools before loading the inspected page (reload if needed).
2. Select FrilLens and press Start. Search and filter the current document's image requests and DOM/CSS references. Use Scan DOM after dynamic changes.
3. Select an asset to preview its cached DevTools response or validated inline SVG. SVG source is shown as selectable text; save authorized assets on request. No request is replayed.
4. Stop to clear all session data. Navigation and a 10-minute timeout also stop inspection.

DOM discovery checks up to 3,000 elements across the top document, accessible open Shadow DOM roots, and accessible same-origin `<iframe>` documents: `img` `currentSrc`/`src` (plus `<picture>`/`<source>` fallback URLs without triggering lazy loads), `video` `poster`, computed CSS URLs (`background-image`, `image-set()`, `mask-image`, `-webkit-mask-image`, `list-style-image`, `border-image-source`, `::marker`, and pseudo-element `content`/`::before`/`::after`), and inline SVG. Known image extensions appear as metadata without a recorded body; extensionless references match against network entries. Standalone SVGs are preserved and rendered natively in isolated `<img>` Blob URLs up to 5 MiB (network/blob) or 256 KiB per inline SVG (2 MiB per session), while export security is enforced separately via `DOMPurify` + `css-tree` + visual fidelity comparison (with safe `.png` fallback or `Export restricted` when unsafe). Cross-origin iframes, closed Shadow DOM, and Canvas/GPU-generated images are not traversed. A maximum of 200 displayed assets and 200 additional unmatched DOM URL references (within a session-wide 32 MiB cache / 16 MiB pending-read / 4 concurrent-read budget) are retained in memory. Asset names omit query strings and preserve safe original filenames (e.g. `wood.svg`). Chrome may not retain every response body.

Design follows [FrilLab Design Principles](https://github.com/FrilLab/.github/blob/main/DESIGN.md): neutral light/dark surfaces, functional minimalism, shadcn/ui primitives and contextual controls.

## Inspector Modules (v1.0 RC)

- **Asset Explorer & Quick Mode:** Data URL and observed same-document Blob image support, bounded multi-select ZIP export (20 files / 25 MiB, per-file failure reporting), pre-decode dimension guards (`16,384` px / `40 MP`), APNG/GIF multi-frame detection, KTX2/HDR payload validation (`validated_payload` vs `header_only` vs `truncated`, metadata-only without GPU decompression), and GLB/glTF structural integrity + recorded dependency resolution (`16 MiB` model limit; embedded PNG/JPEG/WebP/KTX2 extraction; safe nested ZIP packaging when all recorded dependencies validate complete).
- **Element Inspector:** explicit `$0` inspection via Chrome Elements, computed CSS (including `aspect-ratio`, `object-fit`, `filter`, `backdrop-filter`, `mix-blend-mode`, `mask-*`), custom properties, parent inherited styles, `@layer`/`@container`/`@import`/nested matching declarations, synthetic pseudo-element `content`, `!important` preservation, HTML/CSS reconstruction, copy/save controls, and validated static SVG source.
- **Motion Inspector:** read-only CSS animations, transitions (selected subtree & document), duplicate/multi-offset `@keyframes` with per-keyframe easing, Web Animations API timing (`playbackRate`, scroll/view `timelineType`), SVG timeline & cubic-bezier easing curve visualization, and reduced-motion status. Third-party GSAP / `requestAnimationFrame` / Three.js timelines are intentionally excluded unless explicitly integrated via a reviewed read-only adapter.
- **Shader Inspector:** GLSL ES (1.00 / 3.00) & WGSL (including multi-stage modules and stripped comments/preprocessor directives) from recorded network responses, `<script>` shader tags, and a transactional, token-owned, reversible 2-minute runtime hook (`shaderSource` / `createShaderModule`) with automatic polling and compilation status observation. Plain-text display only; never executed.
- **GPU Inspector:** read-only `<canvas>` & Canvas 2D / WebGL / WebGL2 / WebGPU capability inspection, measured main-thread rAF cadence, transactional opt-in 15s / 120-frame draw/indirect/instanced/compute counter capture with live polling, context-loss tracking, and JSON diagnostic export.

Run `pnpm fixture` for manual exploration or `pnpm test:e2e` for the automated [Chromium & DevTools E2E suite](docs/ASSET_TESTING.md).

### Visual Quick Mode

Open the toolbar popup and switch **ON**. Visible results display thumbnails; select one for its original preview, SVG source or download. Extensionless URLs remain candidates until actual content confirms the type. External previews also start with the explicit ON action; normal CORS still applies, so some images remain inaccessible. Only browser-session tab/origin intent is stored. Use DevTools for recorded responses and deeper analysis.

The selection checkbox selects visible readable assets (up to 20) or clears the selection. Changing the asset filter or search clears selection and detail preview. Click **Download** once to build and download the selected ZIP (up to 25 MiB).

Inline SVG sprites are split into standalone icons where needed, and document-dependent references, computed styles, `currentColor`, CSS variables, and bounded linear WAAPI animations are reconstructed while keeping original captured markup separately inspectable. Ordinary standalone SVGs render natively without unnecessary reconstruction. External sprite URLs are never fetched automatically.

Quick Mode ON survives closing the popup and same-origin reloads while the activeTab grant remains valid. A bounded isolated observer collects image URL metadata only, not response bodies, for a 30-minute document window. Reopen or Refresh to renew; OFF and cross-origin navigation stop detection. Current CSS backgrounds and inline SVG are rescanned on opening/Refresh. DevTools should be open before the page loads. Asset Explorer retains ON on same-origin reload within the original ten-minute session; cross-origin navigation stops it. If an observed image HAR body is missing, it tries an exact URL match in the inspected page resource list via getResources/getContent, without replaying network requests. Missing or ambiguous resources remain unavailable. Popup background URL observation cannot itself recover response bodies.

The Quick Mode refresh icon offers rescan, page reload and cache-bypassing reload. The panel icon opens the shared Quick Mode in the browser side panel (Chrome 116+). The question-mark tooltip uses the OS-specific DevTools shortcut. Chrome DevTools must be opened manually.

Quick Mode prefers recorded image responses from an already open Chrome DevTools window via a local tab-scoped bridge. A selected observed external DOM image blocked by page CORS may request optional host access; after approval the extension can attempt a bounded credentialless read. Permissions can be removed in Chrome extension settings. No debugger or required host permissions, no automatic DevTools opening.

Quick Mode native image previews do not require readable source bytes. Explicit Download original (unverified) asks Chrome to save a discovered HTTP(S) image URL independently of CORS; browser cookies/redirects may apply. Validated downloads and ZIP still use bounded image/SVG validation. No required host access.

Popup and Side Panel reuse the same Quick Mode component and tab/origin detection intent; each view owns its temporary read cache. The Side Panel follows the active tab in its browser window, clears stale results on tab changes and restores only existing opt-in. For a new tab without an activeTab grant, open the toolbar popup and turn ON first. No automatic grant or cross-origin activation.
