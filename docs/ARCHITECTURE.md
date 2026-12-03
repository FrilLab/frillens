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
      export.ts        Original, modified SVG and explicit PNG snapshot artifacts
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

A MIME allowlist is metadata, not validation or authorization. Complete bodies are bounded (5 MiB for images and textures, 16 MiB for models, and 32 MiB for ordinary media; DevTools may allocate complete strings before checks) and validated by encoding, actual byte length, and file signature or XML parsing. SVG preview compatibility, document-dependent reconstruction, and standalone export security are separated:

- **Isolated preview:** Bounded, well-formed SVG documents (preserving standalone SVG bytes without unnecessary allowlist rejections or reconstruction) render via Chrome's native SVG image decoder inside an `<img>` element using a local Blob URL. Captured markup is never inserted via `innerHTML`, `dangerouslySetInnerHTML`, `iframe`, `object`, or `embed`.
- **Selective reconstruction (`lib/assets/svg/resolver.ts`):** Used only when an inline SVG is a definition-only sprite library, references cross-root IDs, uses `currentColor`/`var(--...)`, lacks a valid viewport, or depends on external page CSS/WAAPI animations. Original captured markup is retained separately (`svgOriginal`). Failed reconstructions retain diagnostic state (`status`, `diagnostic`) rather than disappearing silently.
- **Export security (`lib/assets/svg/security.ts`, `styles.ts`, `export.ts`)** uses DOMPurify hooks and CSS Tree parsing. The parser bounds byte size, XML depth, reference expansion, dimensions and filter complexity. Sanitized markup is reparsed and audited independently. The diagnostic report counts removals and records bounded reason codes. The prepared artifact keeps safe original bytes or explicitly names the sanitized/reconstructed SVG. PNG snapshots use validated image-mode inputs and retain the existing origin-clean canvas check.

## DOM discovery

Popup and DevTools share `collectDocumentAssets` (`lib/assets/dom.ts`). Start performs a bounded snapshot after the network log is inspected. The cache-bypassing Reload control starts a fresh document; detection resumes on the same origin within the session deadline. Internal scans remain available for the bounded navigation and discovery lifecycle. The bundled expression scans up to 3,000 shared elements across the top document, accessible open Shadow DOM roots, and accessible same-origin `<iframe>` documents (`img` `currentSrc`/`src`, `<picture>`/`<source>` fallbacks without forcing lazy loads, `video` `poster`, computed `backgroundImage`/`image-set()`/`maskImage`/`-webkit-mask-image`/`listStyleImage`/`borderImageSource`/`::marker`, pseudo-elements, SVG element references, image Resource Timing, and serialized top-level inline SVG). Cross-origin frames and closed shadow roots are skipped. It returns up to 200 deduplicated URL references and 60 inline candidates. Untrusted result fields are checked again in the extension (`256 KiB` per inline SVG, `2 MiB` per session, `256` node styles per SVG / `2048` per scan). No external resource requests or source execution.

## Shared runtime & inspector modules

- `lib/runtime/session.ts`, `object-url.ts`, `budget.ts`, `instrumentation.ts`: operation-owned cancellation scopes & timers, deterministic temporary object URL tracking, session-wide LRU memory/concurrency budget (`SessionResourceBudget`: asset sessions: 64 MiB accounted cache plus pending / 32 MiB pending reserve / 4 concurrent reads; other sessions: 32 MiB cache plus pending / 16 MiB pending reserve / 4 concurrent reads), and transactional token-owned runtime instrumentation with descriptor-preserving uninstallation and rollback.
- `lib/assets/dimensions.ts`: pre-decode binary dimension checks (`16,384` px max dimension / `40 MP` decoded pixel ceiling) plus APNG `acTL` and multi-frame GIF block detection.
- `lib/assets/local.ts`, `blob-reader.ts`, `popup.ts`: data validation, selected observed same-origin Blob reading, and Quick Mode popup `activeTab`/`scripting` adapter.
- `lib/assets/zip.ts`, `package.ts`, `export.ts`: flat generic ZIP (up to 200 entries / 25 MiB payload per part, full selection reviewed once and revalidated before export) kept strictly separate from structured glTF package ZIP (`buildModelPackageZip`, `createStructuredZip`, up to 64 files / 32 MiB with traversal/Windows-reserved/case-collision guards); derived glTF URI normalization never mutates original captured bytes.
- `lib/assets/model.ts`, `texture.ts`, `types/model.ts`: structural GLB/glTF validation (chunk order, bufferView/accessor/sparse bounds, primitives, extensions, `16 MiB` limit, explicit `validationCoverage`), recorded-only companion dependency resolution (`.bin` & images, zero external fetch), embedded signature-checked texture extraction, and KTX2/HDR payload validation (`validated_payload` vs `header_only` vs `truncated`, metadata-only without GPU decompression).
- `lib/elements/inspect.ts`, `components/elements/`: explicit native Elements selection, expanded visual CSS, custom properties, inherited styles, `@layer`/`@container`/nested matching declarations, synthetic pseudo-element `content`, unified SVG security pipeline validation, and read-only HTML/CSS reconstruction.
- `lib/motion/inspect.ts`, `components/motion/`: read-only CSS animation/transition (including selected subtree & comma/duplicate `@keyframes`) and Web Animations API inspection (`playbackRate`, scroll/view `timelineType`) with SVG timeline and cubic-bezier previews. GSAP, `requestAnimationFrame`, Three.js `AnimationMixer`, and Lottie timelines are intentionally excluded unless backed by a separately security-reviewed read-only adapter.
- `lib/shaders/`, `components/shaders/`: GLSL ES (1.00 / 3.00) & WGSL comment/preprocessor-stripped analysis and multi-stage support, composite shader identity, compilation status check, and explicit, transactional, reversible runtime hook with automatic polling.
- `lib/gpu/`, `components/gpu/`: read-only canvas & API detection, rAF cadence timing, and explicit transactional draw/indirect/instanced/compute counter capture with WebGPU async pipeline tracking, context-loss tracking, and live polling.
- `scripts/asset-fixture.mjs`, `scripts/fixtures/assets.mjs`, `scripts/verify-chromium-e2e.mjs`: synthetic loopback fixture generator/servers and automated Chromium + unpacked DevTools E2E suite (`pnpm test:e2e`). See `docs/ASSET_TESTING.md`.

DevTools views clean up on navigation/stop/unmount and never call DevTools-only APIs from Popup. Permissions are `activeTab`, `downloads`, `scripting`, `sidePanel` and `storage`, with optional HTTP(S) host access only.

Quick Mode uses lazy image URL previews for observed DOM references and bounded thumbnail jobs for local or recorded bytes. DevTools can display an observed image independently of its recorded-body read. Native URL requests can involve browser-managed cookies or redirects. Credentialless source reads use separate policies.

## Shared SVG pipeline & limits

Both Popup and DevTools use `lib/assets/svg/` (`parse.ts`, `styles.ts`, `animation.ts`, `security.ts`, `preview.ts`, `resolver.ts`, `export.ts`, `types.ts`), share per-session read caching, and clean up Blob URLs and stale state on refresh, filter changes, OFF/Stop, navigation, and disposal. See [security policy](../SECURITY.md) and [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md).

## Tab-scoped Quick Mode

`entrypoints/background.ts` registers event-driven tab/message listeners; `quick-detection.ts` serializes per-tab state transitions in trusted storage.session. `quick-observer.ts` is a self-contained isolated-world injection, storing bounded image URLs in document memory and cleaning timers/listeners/observers on OFF/pagehide/30-minute expiry. Popup opening restores intent, renews observation and merges historical image URLs into the current bounded DOM snapshot. No background body reads, no automatic cross-origin grants, no Shader/GPU instrumentation. Current inline SVG and CSS are read on demand via the existing pipeline. DevTools does not consume the Quick Mode URL history.

## Quick Mode recorded resource bridge

`entrypoints/devtools/main.ts` registers a local runtime port while Chrome DevTools is open, even when FrilLens's panel is not selected. `bridge-broker.ts` routes bounded requests from the own Popup or Side Panel only, checking active tab and trusted ON intent; `quick-recorded.ts` checks current document origin/timeOrigin before and after reading HAR or exact loaded resources. Quick Mode merges image records with the DOM snapshot. It can also request a complete size-bounded recorded video for a selected DOM video. Both views share the local content and SVG pipeline. No background response cache. When recorded access is unavailable, only observed DOM URLs may use normal CORS reads or user-approved optional host fetch from the extension page. No debugger or server backend. The panel's independent professional inspection session remains separate; shared full-session caching is not implemented.

`entrypoints/popup` and `entrypoints/sidepanel` render the same `QuickAssetExplorer` with compact/expanded layout. The panel opens for the current browser window and follows its active tab; view state and object URLs are invalidated on tab switches. Both views listen for trusted session intent changes. They share the inspector implementation and existing intent, not the in-memory result cache. No new host grant is requested merely by switching tabs. `quick-access.ts` distinguishes a hidden tab URL from a known unsupported page. An explicit ON gesture can request the declared optional HTTP(S) site patterns when the hostname is hidden, then revalidates window/tab/origin before sending an origin-bound start message to the worker. Permission removal reconciles only stored detection intents.


## Acquisition and export

- `recorded-resource.ts` prefers a current-document HAR body and falls back to one unambiguous exact loaded resource. Network status, URL identity, time origin, and size are considered before accepting records. The bridge works while DevTools is open with another panel selected.
- `resource-reader.ts` implements bounded streamed reads and content validation. Quick Mode prefers the bridge, then a previously granted exact host pattern, then ordinary credentialless page CORS. Requesting a new optional grant remains a separate user action after an observed image read fails. DevTools may reuse an existing grant for an explicitly selected observed image. Native rendering, unverified downloads and validated export are independent of these source strategies.
- `native-download.ts` starts an explicit unverified Chrome image download from an eligible observed URL. The UI distinguishes request initiation from completion and interruption. Known invalid, restricted, modified or oversized images cannot use the unverified path.
- `media.ts` separates native video rendering from complete-file export. Export requires a bounded complete recording or accessible local Blob, accepted container structure and Chromium metadata decode. Fragmented, encrypted, stream-only and unsupported files remain unavailable for export.
- The developer build shows bounded acquisition diagnostics, including strategy, known HTTP status and MIME, byte counts and sanitizer removals. It excludes URLs, headers and source bodies. ZIP validates entries independently and reports skipped filenames; it requires at least one validated entry.


Chromium API references for these flows include [DevTools HAR data](https://developer.chrome.com/docs/extensions/reference/api/devtools/network), [inspected-window resources and reload](https://developer.chrome.com/docs/extensions/reference/api/devtools/inspectedWindow), [extension-context cross-origin requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests), and [download state](https://developer.chrome.com/docs/extensions/reference/api/downloads).

Batch ZIP parts use the existing Chrome downloads permission and wait for the requested download ID to reach complete or interrupted before releasing their local Blob URL. Cancellation stops future parts and cancels only the currently monitored request; a two-minute completion timeout also cancels that request. Completed parts remain saved. Browser confirmation and danger warnings are never accepted automatically.


## Local processing

```text
Popup / Side Panel / DevTools
    → authorized acquisition, permission and export policy
      → interactive Worker → Rust/WASM, MediaInfo, file-type and static inspection
      → bulk Worker → incremental media validation and ZIP32 writing
      → extension previews → browser surfaces and lazy Three.js WebGL2
```

- `frillens-binary` is a native library for incremental ISO media structure, GLB layout, PNG/JPEG/WebP header details, incremental PCM/IEEE float RIFF/WAVE, and bounded SFNT/WOFF font diagnostics. The ISO parser walks supported box hierarchies, rejects protected/fragmented metadata, and checks supported chunk offsets against media data ranges at EOF. It does not decode frames or verify every sample table. TypeScript retains the existing complete-body WebM and audio validators, browser codec checks, raster guards, glTF dependency policy, DOMPurify and CSS Tree. ISO, WAV, and streamed MP3 validation report unavailable if the Rust runtime cannot initialize. A Rust processing limit stays a limit. WebM and other complete-body audio formats keep their existing Worker-based TypeScript validators.
- `frillens-archive` writes ZIP32 headers, descriptors, central directory and CRC32 incrementally. It stores ordinary binary/media entries and can incrementally deflate text entries up to 32 MiB in the file-backed path and 256 KiB in the bounded Blob fallback. Filename validation, case-folded uniqueness, entry count, input and output limits are enforced in Rust. Separate glTF package export preserves nested dependency paths with the existing TypeScript builder.
- `frillens-wasm` exposes a versioned ABI for incremental ISO, WAV, and streamed MP3 validation, GLB layout, raster and font inspection, and ZIP writing. A pinned wasm-bindgen CLI creates bindings and a module under ignored `public/wasm`; normal WXT development, build and ZIP commands generate them automatically. The dedicated Worker initializes the local module on first use.
- `AssetWorker` uses an interactive lane and a bulk lane per view, each with one active job and at most four queued jobs. Queue residence is limited to 20 seconds. Requests carry IDs and cancellation scope. Cancellation asks the active Worker to release its reader or sink, then terminates it within a bounded grace period if needed. Navigation, selection changes, timeouts and view closure invalidate work. Progress is rate-limited for chunk jobs. Worker failures produce structured errors.
- `binary-source.ts` provides bounded random-access Blob slices (including File and already acquired Data URL/DevTools bodies) and a sequential stream reader. DevTools HAR and its recorded bridge still receive complete response bodies. A stream wrapper cannot avoid those allocations.
- The Quick Mode isolated world can make one backpressured read for a selected observed same-origin MP4/MOV/M4A/PCM or float WAV/MP3. It binds to the active document, omits credentials and referrers, rejects redirects and partial responses, and never assembles ranges. It reads chunks up to 1 MiB (512 MiB total, 120 seconds overall, 8 seconds of inactivity per read) and stops on cancellation, expiry or page exit. The view accounts for a 4 MiB transient reservation in the existing 64 MiB session budget. ISO metadata is limited to 2 MiB of current movie data and 65,536 chunk offsets. Budget accounting is distinct from browser process memory.
- Chromium extension scripting messages carry one Base64 chunk per pull. The extension transfers the sequential stream to the Worker. Blobs are shared as immutable structured clone handles; only the needed slice is read. wasm-bindgen copies each input slice into linear memory. MediaInfo uses bounded random-access Blob slices and has its own read, byte and cancellation limits.
- Large media reports supported container inspection through EOF, incomplete input or unavailable inspection. In the expanded Side Panel, a user-selected file destination commits only after the Worker accepts the staged byte sequence through EOF. The existing badge still represents the complete-body verification path. Existing browser-native downloads keep their consent and URL restrictions. Known protected media, MIME contradictions and rejected exports cannot use that fallback.
- Batch ZIP writing uses a transferable writable stream. Where the expanded Side Panel can open the Chrome save picker, it writes up to 512 MiB of input with a 2 MiB output overhead allowance. It prepares one immutable validated Blob at a time, writes its slices under backpressure, and commits only after ZIP32 finalization. Otherwise, Chrome downloads takes one bounded Blob per part (25 MiB input plus a 128 KiB output allowance). Archive input Blob references and the central directory remain bounded. No OPFS, service, or extra permission is required.
- GLB and glTF details show declared per-primitive vertex entries and triangle counts, topology, index types, sparse accessor presence and mesh-local accessor bounds where calculable. Renderer output, node transforms and compressed geometry are outside those counts. Raster details show estimates for one RGBA8 frame. Texture details estimate known Vulkan format allocations and HDR RGB32F memory. Explicit inspection still uses the browser-native preview and Copy image paths. GLSL and WGSL inspection reports declared workgroups in addition to existing static metadata. It never compiles or runs captured shaders.
- DevTools local GLB inspection reads at most 2 MiB of JSON and bounded chunk headers for files up to 256 MiB. It verifies declared layout and ranges without reading BIN bytes and labels the result metadata-only. Recorded model bodies remain bounded to 16 MiB. Local GLB rendering admits up to 32 MiB after checking scene depth, accessor expansion, textures, skeletons, animation channels, and instance workload.
- The lazy Three.js WebGL2 renderer uses a single active viewer per view. Geometry, scene depth and textures have separate admission limits. The loader resolves only browser-local, approved resources. Preview jobs release controls, animation frames, texture and geometry allocations, and temporary URLs. HDR uses a bounded bundled decoder and exposure display. KTX2 channel preview accepts 2D uncompressed RGBA8 mip levels.
- Recorded TTF, OTF and WOFF fonts use Rust table, decompression and metadata limits. Preview registers a generated name in a script-disabled iframe and removes the font on closure. Unicode coverage is sampled and character axes are source metadata.
- GPU capture diagnostics display the duration between main-thread animation frames and instrumented call counts. Static shader inspection reports declarations without executing source or expanding preprocessing directives.

See [processing verification and measurements](ASSET_TESTING.md#worker-and-wasm-processing).


## Phase 3 acquisition and output

- Popup and Side Panel use the same categories, Worker handlers, detail components and export policy. Advanced Quick Mode candidates come from bounded same-origin Resource Timing records and accessible same-origin `@font-face` URLs. Discovery retains URLs. Explicit inspection performs a bounded credentialless read. The expanded view enables WebGL2 rendering for the supported small-model subset. DevTools retains its recorded resource and local file paths.
- Large website GLB inspection uses up to 35 bounded reads, one strong ETag with `If-Match`, exact `Content-Range` and lengths, and a 30-second overall deadline. It reads header and JSON segments and skips BIN. Range support is optional; unsupported sources report that complete access or stable byte ranges are required.
- The file-backed ZIP path multiplexes stream headers, chunks, and entry completion through the existing bulk Worker. It validates each source while writing that byte sequence into the pending archive. The archive aborts if a streamed entry changes length, fails validation, or fails acquisition. A known size is required for streamed entries. In-memory parts retain their original bounds.
- The Meshopt decoder ships with Three.js and loads on request. Admission checks compressed and decoded viewport-independent byte estimates, rejects compressed image buffer views, and limits combined Meshopt source and output to 8 MiB. Supported Meshopt views require accessible buffers and unfiltered attributes or indices. Captured external glTF dependencies render only after DevTools resolves exact, unambiguous recorded responses into a bounded derived document. Loader requests remain local. Transmissive materials and Draco/Basis decoders are outside this coverage.
- Single-face WOFF2 decoding uses the pinned OpenType decoder and caps decompressed data and SFNT output at 8 MiB. The application also checks directory, glyph, name, and axis limits. Font previews receive validated original bytes in a script-disabled document.
- Test-only CDP snapshots record main-page JavaScript heap, plus initial benchmark WASM linear memory. These snapshots exclude peak process memory and physical GPU memory. Production capture reports observable API calls and, for numeric WebGL buffer requests, argument bytes.
