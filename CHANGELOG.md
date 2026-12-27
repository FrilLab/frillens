# Changelog

## [1.1.1] — Release candidate

- Light 3D thumbnails and the 3D view with the same generated studio environment and neutral tone mapping. Metallic materials no longer render almost black, and a card now matches its opened view.
- Render consecutive model and material thumbnails with one reused WebGL context and environment. It holds no model data, is released after two idle seconds, when the view is hidden, and before an interactive 3D or material view opens.
- **Fit view** frames the model tightly in any panel width and frames only the meshes left visible. Clip planes follow the zoom level to prevent flickering surfaces, shaders compile without blocking where the browser supports it, and animation playback no longer redraws the mesh list.
- Discover HDR environments declared on `<model-viewer>`, and `<model-viewer>` references inside open shadow roots and same-origin frames. In frames with many requests, earlier 3D files are no longer crowded out by unrelated entries.
- Sort by declared triangle count.
- Open large website GLB files in one transfer: download, geometry check and 3D view. A spinner, the current step, a percentage and **Cancel** show the progress, and the model appears by itself when ready. It pauses automatic checks of other models and stops when the transfer stalls, not after a fixed two minutes.
- Keep materials, textures and animations for models that exceed the texture budget by lowering only the texture resolution. These models were refused or shown as plain geometry before.
- Show geometry beyond the render budget as a continuous simplified surface with its base colors, in the 3D view and on the card, instead of scattered sample triangles.
- No new permission or dependency. Newly discovered files use the existing bounded read and validation rules.

## [1.1.0] — Published

- Add a read-only **Colors** category to Popup and Side Panel. It collects colors applied to rendered elements (text, backgrounds, gradients, borders, outlines, shadows, SVG paint, pseudo-elements, open shadow roots and same-origin frames), merges equivalent notations, preserves alpha and wide-gamut colors, and follows DOM, theme and SPA changes incrementally. Filter, sort, search, copy as HEX/RGB/HSL, and export TXT, JSON or CSS custom properties. No new permission, request or dependency. See [#226](https://github.com/FrilLab/frillens/issues/226) and [#227](https://github.com/FrilLab/frillens/pull/227).
- Keep declared but unapplied CSS variables separate from the applied-color palette and preserve read-only, local, document-scoped processing. Wide-gamut values retain their native notation when conversion would lose information.
- See the [v1.1.0 release](https://github.com/FrilLab/frillens/releases/tag/v1.1.0).

## [1.0.1] — Published

- Simplify activation and the inactive guide; automatically discover all supported asset categories.
- Improve cross-origin host permission management, automatic reverification and compact host-access UI.
- Resolve safe observed external SVG sprites and fix duplicate-ID handling across repeated observations.
- Make verification independent of Safe mode and filters, and keep rejected retries in a terminal state.
- Improve dynamic SVG and Blob discovery. See the [v1.0.1 release](https://github.com/FrilLab/frillens/releases/tag/v1.0.1).

The v1.0.0 candidate notes below are a historical record of the pre-separation codebase, not a description of the current public product.

## [1.0.0] — Historical pre-separation release candidate

- Harden media discovery and source resolution: establish `classifyMediaSourceEvidence()` as the single source of truth across `Asset` → `VideoAsset`, register dynamic progressive acquisition on late Resource Timing MIME promotion without duplicating cards, keep 64 KiB prefix checks explicitly partial (`protectionStatus: "unknown"`), block queued/retried downloads when late EME protection arrives, assign stable `WeakMap` identities to simultaneous `srcObject` elements, enforce timeouts and strict `Content-Range` checks on bounded range reads, and preserve accurate container extensions (never mislabeling WebM or audio as `.mp4`).
- Display viewport-gated, cached material sphere snapshots or actual texture fallbacks; hide empty asset categories by default with an accessible expand/collapse control.

- Harden MP4 fragment parsing and Worker timeouts, enforce selected HLS/DASH track integrity, protect live recording commit boundaries, and recover orphaned OPFS staging files without deleting active outputs in another view.
- Retain active operations and bound terminal history to 50 entries; release obsolete retry callbacks, progress trackers and abort listeners. Load streaming muxing and preview processing on demand.
- Prepare the public FrilLens – Image & Asset Downloader title and localized descriptions, and verify package/manifest version parity. Public publication remains pending maintainer approval and exact-candidate QA.

- **Final Product Integration & Release Candidate Hardening:**
  - Integrate Video Downloader into the public Quick interface (`QuickAssetExplorer` in Popup and Side Panel): lazy HLS/DASH manifest inspection, variant/audio selection via `VideoDownloadPanel`, MSE streaming preview (`attachStreamingPreview`), incremental TS→fMP4 and dual-track fMP4 A/V muxing offloaded to `media-processing.worker.ts` with transferable buffers, user-initiated live HLS recording, and unified operation progress/cancellation/retry via `OperationClient`.
  - Complete large-image streaming validation in Quick Mode by wiring `selectAcquisitionStrategy` and Rust/WASM `raster.stream` (`RasterStreamValidation`) into preview verification for > `5 MiB` rasters, and align HDR/KTX2 complete-buffer limits to `16 MiB`.
  - Connect bounded same-origin external `.gltf` dependency resolution (`resolveQuickGltfRenderBlob` → `bundleObservedGltfDependencies`) into Quick Mode 3D inspection while preserving original `.gltf` downloads and zero implicit host-permission expansion.
  - Enforce real FFmpeg/ffprobe execution in Browser QA (`FRILLENS_REQUIRE_FFMPEG=1`) so `tests/video-engine-integration.test.ts` fails explicitly if media tooling is missing instead of silently skipping.
  - Synchronize `PRIVACY.md`, `CHANGELOG.md`, and release documentation with actual implemented local processing, transient OPFS staging, and permission boundaries.
- Add bounded static GLB, self-contained glTF, HDR and uncompressed 2D RGBA8 KTX2 thumbnails in Popup and Side Panel, sharing the local font thumbnail lane.
- Group validated observed still images into sequences with frame controls, angular coverage labels and original-frame ZIP export.

- Complete full stabilization roadmap Phases 1–6 (#25–#30, #31–#51):
  - **Runtime & Budgets (Phase 1):** add transactional token-owned Shader/GPU hook installation with partial rollback and third-party wrapper preservation (`lib/runtime/instrumentation.ts`), operation-owned cancellation/timer scopes (`lib/runtime/session.ts`), deterministic `ObjectUrlRegistry` cleanup (`lib/runtime/object-url.ts`), session-wide LRU memory/concurrency budgets (`lib/runtime/budget.ts`), and pre-decode raster header dimension guards (`lib/assets/dimensions.ts`).
  - **Chromium Test Infrastructure (Phase 2):** add synthetic pure-Node multi-format raster/animation/3D/KTX2/HDR fixture generators (`scripts/fixtures/assets.mjs`), loopback fixture pages (`scripts/asset-fixture.mjs`), and real unpacked MV3 DevTools & Chromium E2E runner (`pnpm test:e2e`, `scripts/verify-chromium-e2e.mjs`).
  - **Asset Discovery & Preservation (Phase 3):** support `image/apng`/`x-png`/`pjpeg`, HTTP `304`, extension generic-MIME & extensionless promotion, APNG/GIF multi-frame detection, `image-set()`, `<picture>`/`srcset`, `::marker`, open Shadow DOM and accessible same-origin `<iframe>` scanning within shared budgets, revision cache invalidation, and per-file batch failure reporting.
  - **Shader & GPU Instrumentation (Phase 4):** add GLSL ES 3.00 / WGSL comment/preprocessor-stripped lexical analysis and multi-stage support, composite shader identity & automatic runtime polling with compilation status, and accurate GPU attempted/succeeded/instanced/indirect/compute counters, WebGPU async pipeline tracking, context-loss telemetry, and live polling.
  - **Element & Motion Fidelity (Phase 5):** expand visual CSS/pseudo-element/`@layer`/`@container`/nesting/`!important` inspection and unified SVG pipeline security validation; support comma keyframe offsets, duplicate `@keyframes` overrides, high-precision keyframe timing/per-frame easing, scroll/view timelines, and document supported vs unsupported JS/GSAP animation matrix.
  - **3D Models & Textures (Phase 6):** enforce structural GLB/glTF validation (`16 MiB` limit) with honest coverage states, resolve recorded `.bin` and nested texture dependencies without fetching, extract verified embedded textures, build safe nested glTF ZIP packages (`lib/assets/package.ts`, `createStructuredZip`) with traversal/collision guards, and validate KTX2 level-index/DFD/KVD/SGD ranges and Radiance HDR scanlines/RLE.
- Refactor the SVG rendering pipeline (`lib/assets/svg/`) to separate isolated browser-native preview, selective document-dependent reconstruction, and independent export security (`DOMPurify` + `css-tree` + visual fidelity check / PNG fallback), unify Popup and DevTools DOM/response handling, support unknown HAR sizes and ambiguous SVG MIMEs/BOM, and add real XML DOM & Chromium verification.
- Resolve inline SVG sprites and same-document references, preserve original source, and render crisp vector thumbnails in Popup and DevTools.

- Initialize WXT Manifest V3 Chrome DevTools scaffold, localized in English, Korean and Japanese.
- Add open-source documentation and CI/security checks.
- Document the frontend inspector roadmap and split the panel into a dedicated UI shell and tested asset classification foundation. No resource capture yet.
- Add initial network Asset Explorer, with user-started inspection, search/filter, local preview and individual download of supported images, GIF and restricted static SVG.
- Apply FrilLab neutral design tokens and shadcn/ui primitives.
- Add bounded top-document DOM image and CSS background discovery, validated inline SVG source view and manual DOM rescan without additional permissions.
- Fix CI-reported Biome formatting and DevTools evaluation callback types.
- Add initial Data/Blob image support, bounded multi-select ZIP export, GLB/glTF metadata and texture references, and selected-element CSS inspector.
- Add synthetic loopback browser fixture and manual acceptance checklist.
- Add a localized toolbar usage-guide popup and verify both popup and DevTools entrypoints in the built manifest.
- Stabilize Phase 0 defects (enable 3D model download, prevent BatchDownload focus-loss remount, serialize Blob reads, add DOM scan timeout guard).
- Upgrade toolbar Popup to functional Quick Mode (`activeTab` + `scripting`) with search, filters, previews, SVG copy, and batch ZIP export.
- Extend 3D/Texture Inspector with glTF buffer/accessor/extension metadata and KTX2/HDR header inspection.
- Enhance Element Inspector with bounding coordinates, box summary, CSS custom properties, inherited styles, HTML/CSS reconstruction, and copy/save controls.
- Add Motion Inspector, Shader Inspector, and GPU Inspector DevTools views, extend synthetic loopback fixtures, and record real Chrome browser verification.

The pre-separation candidate described above was not the asset-only v1.0.0 build now listed publicly. The current v1.0.1 candidate remains unpublished.

- Improve Quick Mode with a visual thumbnail grid, extensionless image candidates, verified type/size updates, and opt-in ordinary-CORS external preview reads.
