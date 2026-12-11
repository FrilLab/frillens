# FrilLens development instructions

## Product Scope

FrilLens is the public, asset-focused frontend rendering resource inspector. Its authorized workflows are:

- **Images and SVG** (raster, safe SVG inspection/editing, animated images, sequences and 360°).
- **3D assets and materials** (GLB/glTF, textures including Radiance HDR and KTX2, material inspection).
- **Fonts** (format validation, family grouping, local previews and export).

## Product separation — mandatory development freeze

The maintainer has preserved the existing implementation in the separate FrilLens Plus product track. Video/audio downloading, HLS/DASH, live recording, media-specific intelligence, DevTools panels, recorded-resource bridges, and Element/Motion/Shader/GPU inspectors are outside this repository's future public scope.

- Do not implement, extend, refactor for new functionality, or resume queued Video/DevTools features here. Do not introduce a Plus licensing or payment system.
- Until the dedicated removal PR lands, these implementations and their tests still exist. Maintain current security checks and required CI; only address necessary security fixes, regressions blocking safe separation, or explicitly approved migration work.
- Documentation changes alone do not disable code. Remove legacy UI, entrypoints, workers, modules, build profiles, dependencies and tests only in a separate reviewed change after tracing shared dependencies.
- Preserve shared DOM/Shadow DOM/frame discovery, asset classification, raster/animated-image validation, model/texture/font processing, Rust/WASM, authorization, streaming acquisition, operation ownership, ZIP and native saving. Do not delete shared validators based only on media-related names.
- After separation, require absence of legacy executable modules in the public package, actual asset-only Chromium QA, and synchronized manifest, locale, privacy and release disclosures before publication.
- Historical implementation notes below remain binding safety requirements for surviving code until it is removed. They are not instructions to continue advanced feature development. This section takes precedence over earlier roadmap and feature instructions.

FrilLens is **not** a website copier, DRM/access-control bypass tool, or unattended bulk scraper.

Use WXT, strict TypeScript, React, Tailwind CSS, Chrome i18n, Biome, Vitest, Rust/WASM, and pnpm. Keep the default WXT entrypoint structure. Do not add backend services, databases, external telemetry, i18n libraries, or unnecessary runtime dependencies. Follow [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md) and FrilSub's functional minimalism: shadcn/ui primitives, semantic neutral light/dark colors, accessible contextual controls, responsive layout, no redundant or decorative UI.

See [roadmap](docs/ROADMAP.md), [architecture](docs/ARCHITECTURE.md), [asset testing](docs/ASSET_TESTING.md), and [CI maintenance](docs/CI_MAINTENANCE.md).

## Permanent Security & Privacy Requirements (Non-Negotiable)

- **Minimal permissions & explicit user initiation:** No required host permissions, `debugger`, manifest `content_scripts`, `web_accessible_resources`, or unattended background response capture. Optional HTTP(S) host permissions may be requested only on an explicit user gesture (after disclosing scope when the tab URL is hidden, or for an explicitly selected observed asset after a normal CORS read fails). Revalidate active tab/window and origin before activation; never request permissions on view open, tab switch, or navigation.
- **Content authorization & DRM prohibition:** Never bypass access controls, paywalls, authentication walls, or DRM/EME. Encrypted HLS (`#EXT-X-KEY` != `NONE`), DASH `ContentProtection`, EME `mediaKeys`/`encrypted` events, MP4 `pssh`/`encv`/`enca` boxes, and restricted platforms must remain blocked in the service/download layer, not only in UI controls.
- **Credential & privacy protection:** Never collect credentials, supply custom auth headers, expose private data/tokens/signed query parameters in logs or exports, or capture unrelated browsing history. Store tab/origin opt-in and download reconciliation state only in trusted `chrome.storage.session`.
- **Untrusted-input validation:** Treat all discovered URLs, DOM attributes, HTTP headers, MIME types, manifests (HLS/DASH), and binary payloads as untrusted. MIME classification is metadata, not validation or authorization. Never fetch discovered URLs during discovery. Reject XXE/`<!DOCTYPE`/`<!ENTITY` in XML manifests.
- **No remote executable code or captured code execution:** Never load remote scripts/WASM or execute page-supplied code in extension contexts. Keep SVG source as text; render previews via isolated native `<img>` Blob URLs, never `innerHTML`/`dangerouslySetInnerHTML`/`iframe`/`object`/`embed`. Render 3D models only in the extension from locally acquired, preflighted bytes with network access forbidden in model loaders.
- **Sender & document validation:** Restrict background/bridge worker messages to exact own extension pages (`popup`, `sidepanel`, `devtools`/`panel`). Bind operations, handoffs, and recorded-resource lookups to exact tab, window, document origin, and observation generation. Clear per-view results on active-tab changes and navigation.
- **Local processing & Chrome Web Store compliance:** Keep all parsing, decoding, muxing, and archiving strictly local, lazy, and bounded. Pin GitHub Actions to full commit SHAs. Never claim Chrome Web Store approval or feature completion without concrete evidence. Do not publish or merge without owner approval.

## Architectural Principles & Execution Boundaries

- **Build profiles:** The default Quick Profile ships `background`, `popup`, and `sidepanel`. The internal Full Profile also ships `devtools` and `panel`. Full alone can inspect DevTools-recorded responses via a tab/document-scoped local bridge; Quick packages neither end of this bridge.
- **Same Features, Different Layouts:** Popup and Side Panel share `QuickAssetExplorer`. Layout controls presentation; runtime capabilities control execution; permissions control resource access; budgets control workloads; lifecycle controls ownership; routing chooses the execution surface. Use a one-time, document-scoped handoff with fresh user consent when moving work to a persistent Side Panel view.
- **View-owned lifecycle & MV3 boundaries:** Workers, renderers, muxers, and pending writable files belong to their originating inspection view and cancel/release resources on tab change, navigation, OFF, permission loss, or view closure. Chrome owns accepted native `chrome.downloads` originals. Offscreen Documents, permanent background processing hosts, and Service Worker keep-alives remain excluded.
- **Layer separation:** Keep entrypoints thin, UI in `components/`, pure domain and inspection logic in `lib/`, and pure data contracts in `types/`. Domain modules must not depend on React components. Workers and rendering modules must not control Popup/Side Panel UI state. Avoid speculative abstractions.
- **Rust/WASM execution boundary:** Keep `wasm-bindgen` output generated, locally packaged, and lazy-loaded only by dedicated Worker contexts (never UI components or background service worker). TypeScript owns permissions, acquisition, browser rendering, download policy, and lifecycle. Maintain `#![forbid(unsafe_code)]` in Rust crates. A Rust processing limit or initialization failure must never promote an asset via a weaker fallback.
- **Orthogonal trust & validation states:** Keep complete-body validation, streamed container validation, prefix/layout inspection, browser-native preview, and unverified original download status distinct. Header checks never imply complete payload verification; rendering failures never invalidate verified metadata.

## Current Implementation Policies & Resource Budgets (including transitional legacy code)

- **Adaptive processing & resource-budget ceilings:** Complete-body in-memory caps (`5 MiB` raster/font/SVG, `16 MiB` model/specialized texture, `32 MiB` ordinary media) select an acquisition strategy (`complete`, `range`, `stream`, `prefix`, `native_only`) rather than blanket-rejecting larger or unknown-size assets from discovery, metadata inspection, streaming validation, adaptive preview, or policy-permitted original downloads. Streaming Rust/WASM validators (ISO/MP4/MOV/M4A, WAV, MP3, raster, HDR) and GLB range/prefix readers enforce working-memory, structural, decoded-pixel, and overflow budgets rather than arbitrary total source-size ceilings.
- **Session resource budgets:** Asset sessions account for at most `64 MiB` retained plus pending payload reservations (`32 MiB` pending, 4 concurrent reads), with separate tracking for estimated GPU allocations and deduplicated in-flight operations.
- **Image & SVG workflows:** Observed DOM image URLs may load in `<img>` only after Quick Mode ON (no referrer, no injected SVG markup). Explicit browser-native original downloads require observed HTTP(S) assets not known to be invalid or restricted; acquisition/session limits may permit only the existing consented, unverified original route with matching extensions, never a payload safety limit bypass. Image sequences derive only from observed, verified same-document static raster frames (no guessed requests or synthetic frames).
- **Video & authorized streaming workflows (`lib/video/`):** Progressive media supports bounded HEAD/Range metadata probing and explicit native download (including larger ordinary HTTP(S) media with matching extensions after user warning, without claiming Verified status). Authorized, unencrypted HLS (MPEG-TS / fMP4) and DASH (fMP4 VOD) support MSE preview, bounded-concurrency segment fetching, incremental TS→fMP4 / dual-track A/V muxing, and user-initiated live HLS recording — all view-owned with protected-media checks enforced in the service layer and no client-side transcoding.
- **Temporary local storage:** FrilLens holds **no persistent disk cache of inspected sources**. Transient, operation-scoped origin-private file system (OPFS) staging is permitted only for the existing authorized visual asset workflows: large raster preview and GLB sequential validation/preview, during an explicitly enabled, document-scoped inspection or a user-requested operation. Do not stage unrelated sources or introduce background collection, cross-session caching or new staging consumers. Use the existing shared origin-wide Web Lock, quota estimation/headroom and format-specific byte/decoded-resource limits; never fall back to unlocked staging. Staged data stays local, is never an export or trust verdict, and must be validated before use in rendering/export. Abort incomplete writes and attempt removal on completion, cancellation or error; abrupt termination or failed removal may leave temporary debris until the next lock-protected startup/operation cleanup. Never reuse abandoned files. File-backed ZIP saves remain separate user-selected writable destinations, committed transactionally after exact-input validation and archive finalization. Do not expand storage scope or budgets without maintainer security review.
- **3D, texture, and font workflows:** Local Blob reading is limited to observed same-origin blob references. Large same-origin website GLB ranges require strong `ETag`, checked `Content-Range`, fixed request budget, and no redirects; sequential prefix reads cap JSON at `2 MiB` (up to GLB's u32 container ceiling). Static advanced thumbnails (`192 × 112` PNG) use one view-owned lane, format-appropriate acquisition budgets, decoded-resource limits (with geometry-only snapshot fallback when model textures exceed thumbnail pixel/memory budgets, plus snapshot reuse from already-loaded Inspector scenes), and an `8 MiB` derived PNG cache. Admitted models/KTX2 may use locally packaged hash-pinned Draco and Basis ETC1S/UASTC decoders in a static Worker with heap/allocation caps. Font previews register only a generated family in a script-disabled isolated document.
- **Archive exports:** Keep generic flat ZIP (`25 MiB`/part in-memory Blob fallback, up to `1 GiB` input in file-backed streaming ZIP32, 200 entries) strictly separate from structured glTF package export (`64` files / `32 MiB`). Streamed ZIP entries must pass validation through EOF on the exact bytes submitted to ZIP32; any entry failure aborts the pending archive.
- **Extended format inspection:** `file-type` (bounded signature identification) and locally packaged `mediainfo.js` WASM run lazily on user-opened detail within existing byte limits; additional formats remain unverified.

## Mechanically Enforced Checks & CI Separation

Do not duplicate mechanically enforced rules in prose when automated checks guard them:

- **Lint & static security (`pnpm lint`):** Biome enforces formatting, import ordering, `noGlobalEval`, `noDangerouslySetInnerHtml`, `noDocumentCookie`, `noExplicitAny`, `noConsole` (except `warn`/`error`), React hook rules, accessibility, and error-handling rules.
- **Type safety (`pnpm typecheck`):** Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- **Architecture boundaries (`pnpm verify:architecture`):** Verifies layer dependency directions, zero value-import circular dependencies, approved WASM loader contexts, thin entrypoints, and oversized-file growth thresholds.
- **Packaging & manifest (`pnpm zip`, `pnpm verify:manifest`, `pnpm zip:full`, `pnpm verify:manifest:full`):** Verifies MV3 manifest permissions, CSP (`'self' 'wasm-unsafe-eval'`), en/ko/ja locale key parity, bundle provenance, SHA-256 inventory, local WASM validity, hash-pinned decoders, and absence of remote executable URLs.
- **Rust & WASM (`pnpm rust:fmt`, `pnpm rust:clippy`, `pnpm rust:test`, `pnpm wasm:build`):** Enforces formatting, zero Clippy warnings, unit tests, and bounded `proptest` invariants.
- **Fast CI vs Browser QA:** Keep fast required PR CI separate from full Browser QA (Chromium/FFmpeg/large-file E2E) and scheduled fuzzing (`rust-fuzz.yml`). Never reintroduce Chromium/FFmpeg or unbounded fuzzing into routine required PR checks without maintainer approval. Run Browser QA for release candidates and high-risk changes; document actual browser evidence and failures.

## Changes Requiring Explicit Maintainer Security Review

Do not implement any of the following without explicit maintainer approval and security review:

- Requesting broader or required host permissions, new manifest permissions, or manifest `content_scripts`.
- Introducing Offscreen Documents, persistent background processing hosts, or Service Worker keep-alives.
- Expanding local storage beyond transient operation-scoped OPFS staging (e.g., persistent cross-session caches or asset libraries).
- Weakening CSP, decoder hash pinning, protected-media/DRM blocks, or required CI security checks.
- Merging pull requests or publishing releases.
