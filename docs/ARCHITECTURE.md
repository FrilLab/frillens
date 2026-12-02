# Architecture

FrilLens is a WXT Manifest V3 DevTools extension. React is the UI adapter; domain logic remains independent of React.

```text
entrypoints/
  devtools/            DevTools panel registration
  panel/               React bootstrap and semantic design tokens
components/
  panel.tsx            Panel composition
  assets/
    asset-explorer.tsx  Search/filter, selection, preview and download
  ui/                  Shared shadcn/ui primitives
lib/
  assets/
    classify.ts        MIME classification
    signatures.ts      Raster signature & content-based SVG sniffing
    resource.ts        Bounded metadata projection & filename preservation
    content.ts         Body decoding and typed Blob validation
    dom.ts             Shared top-document scan & untrusted result parsing
    devtools.ts        Tab-scoped DevTools inspection session
    popup.ts           Quick Mode activeTab/scripting inspection session
    svg/
      types.ts         SVG status, diagnostics, budgets & representation types
      parse.ts         BOM/UTF-8 decoding, XML parsing & budget checks
      styles.ts        css-tree stylesheet/style validation & computed style projection
      animation.ts     Declarative animation validation & WAAPI reconstruction
      security.ts      DOMPurify + css-tree export security policy
      preview.ts       Isolated browser-native SVG preview pipeline
      resolver.ts      Selective sprite/reference & style reconstruction
      export.ts        Visual fidelity comparison & PNG fallback export
types/
  asset.ts             Asset contract
tests/                 Synthetic tests
public/_locales/       Chrome en/ko/ja catalogs
docs/                  Roadmap and architecture
```

## Dependency direction

Browser entrypoints → UI → inspection adapter and domain modules → types. The DevTools adapter owns the session, the bounded URL deduplication set and opaque response readers, bounded unmatched DOM references and validated static inline SVG. UI receives projected metadata and selected SVG source. Network body access occurs on selected or visible thumbnail reads via DevTools getContent. For an observed image with missing HAR body or a known-format DOM-only URL, the adapter may look up an exact current-page resource via getResources/getContent; no HTTP replay. Inline SVG is collected using a fixed top-document expression and validated before retention. DOM URLs merge into network entries by normalized URL, or appear as extension-inferred metadata without a body. The preview uses local object URLs, revoked on selection changes and stop.

Inspection is explicitly started, bounded to current-document requests (by document time origin), 200 displayed assets, 200 extra unmatched references and ten minutes; navigation clears previous data and same-origin navigation resumes within the original deadline. Cross-origin navigation stops it. Older network entries are excluded even if the Network log is preserved. Metadata from requests missing reliable time information is excluded.

## Asset handling

A MIME allowlist is metadata, not validation or authorization. Bodies are bounded (5 MiB network/blob; unknown HAR response sizes are read and checked post-read) and validated by encoding, actual byte length, and file signature or XML parsing. SVG preview compatibility, document-dependent reconstruction, and standalone export security are separated:

- **Isolated preview:** Bounded, well-formed SVG documents (preserving standalone SVG bytes without unnecessary allowlist rejections or reconstruction) render via Chrome's native SVG image decoder inside an `<img>` element using a local Blob URL. Captured markup is never inserted via `innerHTML`, `dangerouslySetInnerHTML`, `iframe`, `object`, or `embed`.
- **Selective reconstruction (`lib/assets/svg/resolver.ts`):** Used only when an inline SVG is a definition-only sprite library, references cross-root IDs, uses `currentColor`/`var(--...)`, lacks a valid viewport, or depends on external page CSS/WAAPI animations. Original captured markup is retained separately (`svgOriginal`). Failed reconstructions retain diagnostic state (`status`, `diagnostic`) rather than disappearing silently.
- **Export security (`lib/assets/svg/security.ts`, `styles.ts`, `export.ts`):** Enforced independently using `DOMPurify` (SVG + SVG Filters profiles with strict hooks), `css-tree` AST validation (blocking `@import`, `@font-face`, external `url(...)`, CSS escapes, `expression()`), DTD/XXE/PI rejection, animation attribute/timing checks, and reference graph cycle/expansion bounds. Clean standalone SVGs export with original bytes and original filenames (e.g. `wood.svg`). When sanitization is required, isolated rendering is visually compared against sanitized rendering; if sanitization materially changes graphics, a non-tainted `.png` fallback is offered (never saving PNG data with an `.svg` filename), or export is restricted (`Export restricted`).

## DOM discovery

Popup and DevTools share `collectDocumentAssets` (`lib/assets/dom.ts`). Start performs a bounded snapshot after the network log is inspected. Scan DOM repeats it on demand for dynamic changes. The bundled expression scans up to 3,000 shared elements across the top document, accessible open Shadow DOM roots, and accessible same-origin `<iframe>` documents (`img` `currentSrc`/`src`, `<picture>`/`<source>` fallbacks without forcing lazy loads, `video` `poster`, computed `backgroundImage`/`image-set()`/`maskImage`/`-webkit-mask-image`/`listStyleImage`/`borderImageSource`/`::marker`, pseudo-elements, and serialized top-level inline SVG). Cross-origin frames and closed shadow roots are skipped. It returns up to 200 deduplicated URL references and 60 inline candidates. Untrusted result fields are checked again in the extension (`256 KiB` per inline SVG, `2 MiB` per session, `256` node styles per SVG / `2048` per scan). No external resource requests or source execution.

## Shared runtime & inspector modules

- `lib/runtime/session.ts`, `object-url.ts`, `budget.ts`, `instrumentation.ts`: operation-owned cancellation scopes & timers, deterministic temporary object URL tracking, session-wide LRU memory/concurrency budget (`SessionResourceBudget`: 32 MiB retained cache / 16 MiB pending reserve / 4 concurrent reads), and transactional token-owned runtime instrumentation with descriptor-preserving uninstallation and rollback.
- `lib/assets/dimensions.ts`: pre-decode binary dimension checks (`16,384` px max dimension / `40 MP` decoded pixel ceiling) plus APNG `acTL` and multi-frame GIF block detection.
- `lib/assets/local.ts`, `blob-reader.ts`, `popup.ts`: data validation, selected observed same-origin Blob reading, and Quick Mode popup `activeTab`/`scripting` adapter.
- `lib/assets/zip.ts`, `package.ts`, `export.ts`: flat stored generic ZIP (`createAssetZip`, up to 20 files / 25 MiB) kept strictly separate from structured glTF package ZIP (`buildModelPackageZip`, `createStructuredZip`, up to 64 files / 32 MiB with traversal/Windows-reserved/case-collision guards); derived glTF URI normalization never mutates original captured bytes.
- `lib/assets/model.ts`, `texture.ts`, `types/model.ts`: structural GLB/glTF validation (chunk order, bufferView/accessor/sparse bounds, primitives, extensions, `16 MiB` limit, explicit `validationCoverage`), recorded-only companion dependency resolution (`.bin` & images, zero external fetch), embedded signature-checked texture extraction, and KTX2/HDR payload validation (`validated_payload` vs `header_only` vs `truncated`, metadata-only without GPU decompression).
- `lib/elements/inspect.ts`, `components/elements/`: explicit native Elements selection, expanded visual CSS, custom properties, inherited styles, `@layer`/`@container`/nested matching declarations, synthetic pseudo-element `content`, unified SVG security pipeline validation, and read-only HTML/CSS reconstruction.
- `lib/motion/inspect.ts`, `components/motion/`: read-only CSS animation/transition (including selected subtree & comma/duplicate `@keyframes`) and Web Animations API inspection (`playbackRate`, scroll/view `timelineType`) with SVG timeline and cubic-bezier previews. GSAP, `requestAnimationFrame`, Three.js `AnimationMixer`, and Lottie timelines are intentionally excluded unless backed by a separately security-reviewed read-only adapter.
- `lib/shaders/`, `components/shaders/`: GLSL ES (1.00 / 3.00) & WGSL comment/preprocessor-stripped analysis and multi-stage support, composite shader identity, compilation status check, and explicit, transactional, reversible runtime hook with automatic polling.
- `lib/gpu/`, `components/gpu/`: read-only canvas & API detection, rAF cadence timing, and explicit transactional draw/indirect/instanced/compute counter capture with WebGPU async pipeline tracking, context-loss tracking, and live polling.
- `scripts/asset-fixture.mjs`, `scripts/fixtures/assets.mjs`, `scripts/verify-chromium-e2e.mjs`: synthetic loopback fixture generator/servers and automated Chromium + unpacked DevTools E2E suite (`pnpm test:e2e`). See `docs/ASSET_TESTING.md`.

DevTools views clean up on navigation/stop/unmount and never call DevTools-only APIs from Popup. Permissions are `activeTab`, `downloads`, `scripting`, `sidePanel` and `storage`, with optional HTTP(S) host access only.

Quick Mode visual results use bounded lazy thumbnail jobs and update asset metadata after validated reads. External preview requests are initiated by the ON switch, scoped to the current scan and subject to normal CORS. The DevTools adapter still reads recorded response bodies without replaying requests.

## Shared SVG pipeline & limits

Both Popup and DevTools use `lib/assets/svg/` (`parse.ts`, `styles.ts`, `animation.ts`, `security.ts`, `preview.ts`, `resolver.ts`, `export.ts`, `types.ts`), share per-session read caching, and clean up Blob URLs and stale state on refresh, filter changes, OFF/Stop, navigation, and disposal. See [security policy](../SECURITY.md) and [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md).

## Tab-scoped Quick Mode

`entrypoints/background.ts` registers event-driven tab/message listeners; `quick-detection.ts` serializes per-tab state transitions in trusted storage.session. `quick-observer.ts` is a self-contained isolated-world injection, storing bounded image URLs in document memory and cleaning timers/listeners/observers on OFF/pagehide/30-minute expiry. Popup opening restores intent, renews observation and merges historical image URLs into the current bounded DOM snapshot. No background body reads, no automatic cross-origin grants, no Shader/GPU instrumentation. Current inline SVG and CSS are read on demand via the existing pipeline. DevTools does not consume the Quick Mode URL history.

## Quick Mode recorded resource bridge

`entrypoints/devtools/main.ts` registers a local runtime port while Chrome DevTools is open, even when FrilLens's panel is not selected. `bridge-broker.ts` routes bounded requests from the own Popup or Side Panel only, checking active tab and trusted ON intent; `quick-recorded.ts` checks current document origin/timeOrigin before and after reading HAR or exact loaded resources. Popup merges network candidates with its existing DOM snapshot and prioritizes recorded bodies, using the same local content/SVG pipeline as before. No background response cache. When recorded access is unavailable, only observed DOM URLs may use normal CORS reads or user-approved optional host fetch from the extension page. No debugger or server backend. The panel's independent professional inspection session remains separate; shared full-session caching is not implemented.

`entrypoints/popup` and `entrypoints/sidepanel` render the same `QuickAssetExplorer` with compact/expanded layout. The panel opens for the current browser window and follows its active tab; view state and object URLs are invalidated on tab switches. Both views listen for trusted session intent changes. They share the inspector implementation and existing intent, not the in-memory result cache. No new host grant is requested merely by switching tabs.
