# Architecture

## Build profiles

Quick is the default and packages `background`, `popup` and `sidepanel`. Full is internal and adds `devtools` and `panel`. Here, `panel.html` is the DevTools UI and `sidepanel.html` is Chrome’s docked Quick Mode surface.

WXT 0.21.5 reads an explicit entrypoint allowlist from the shared configuration factory. `wxt.full.config.ts` selects Full through WXT’s `--config` option and keeps WXT’s normal development/production modes. Its `outDir` and ZIP template isolate all Full deliverables under `.output/full/`. Build-time aliases select the recorded view transport background setup and the shader Worker handler only for Full. Quick resolves those aliases to an inert module and makes no recorded requests or platform-information lookup. The build writes page, background and Worker chunk provenance and file hashes beside each unpacked directory. Package checks verify the manifest, WXT graph and executable code, then compare every unpacked file against the actual ZIP.


FrilLens is a WXT Manifest V3 extension. React is the UI adapter; domain logic remains independent of React.

```text
entrypoints/
  devtools/            DevTools panel registration
  panel/               Internal DevTools React bootstrap
  popup/               Shared Quick Mode in the toolbar
  sidepanel/           Shared Quick Mode in Chrome’s browser Side Panel
styles/extension.css   Shared Tailwind setup and semantic design tokens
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

Popup and DevTools share `collectDocumentAssets` (`lib/assets/dom.ts`). Start performs a bounded snapshot after the network log is inspected. Quick Mode Refresh reads a fresh bounded snapshot in the existing document. The DevTools cache-bypassing Reload control starts a fresh document and resumes same-origin recording within its deadline. Internal scans remain available for the bounded navigation and discovery lifecycle. The bundled expression scans up to 3,000 shared elements across the top document, accessible open Shadow DOM roots, and accessible same-origin `<iframe>` documents (`img` `currentSrc`/`src`, `<picture>`/`<source>` fallbacks without forcing lazy loads, `video` `poster`, computed `backgroundImage`/`image-set()`/`maskImage`/`-webkit-mask-image`/`listStyleImage`/`borderImageSource`/`::marker`, pseudo-elements, SVG element references, image Resource Timing, and serialized top-level inline SVG). Cross-origin frames and closed shadow roots are skipped. It returns up to 200 deduplicated URL references and 60 inline candidates. Untrusted result fields are checked again in the extension (`256 KiB` per inline SVG, `2 MiB` per session, `256` node styles per SVG / `2048` per scan). No external resource requests or source execution.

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
- `scripts/asset-fixture.mjs`, `scripts/fixtures/assets.mjs`, `scripts/verify-chromium-e2e.mjs`: synthetic loopback fixture generator/servers and automated Quick and Full Chromium suites (`pnpm test:e2e`, `pnpm test:e2e:full`). See `docs/ASSET_TESTING.md`.

DevTools views clean up on navigation/stop/unmount and never call DevTools-only APIs from Popup. Permissions are `activeTab`, `downloads`, `scripting`, `sidePanel` and `storage`, with optional HTTP(S) host access only.

Quick Mode uses lazy image URL previews for observed DOM references and bounded thumbnail jobs for local or recorded bytes. DevTools can display an observed image independently of its recorded-body read. Native URL requests can involve browser-managed cookies or redirects. Credentialless source reads use separate policies.

## Shared SVG pipeline & limits

Both Popup and DevTools use `lib/assets/svg/` (`parse.ts`, `styles.ts`, `animation.ts`, `security.ts`, `preview.ts`, `resolver.ts`, `export.ts`, `types.ts`), share per-session read caching, and clean up Blob URLs and stale state on refresh, filter changes, OFF/Stop, navigation, and disposal. See [security policy](../SECURITY.md) and [FrilLab DESIGN.md](https://github.com/FrilLab/.github/blob/main/DESIGN.md).

## Tab-scoped Quick Mode

`entrypoints/background.ts` registers event-driven tab/message listeners; `quick-detection.ts` serializes per-tab state transitions in trusted storage.session. `quick-observer.ts` is a self-contained isolated-world injection, storing bounded image URLs in document memory and cleaning timers/listeners/observers on OFF/pagehide/30-minute expiry. Popup opening restores intent, renews observation and merges historical image URLs into the current bounded DOM snapshot. No background body reads, no automatic cross-origin grants, no Shader/GPU instrumentation. Current inline SVG and CSS are read on demand via the existing pipeline. DevTools does not consume the Quick Mode URL history.

## Full Profile recorded resource bridge

`entrypoints/devtools/main.ts` registers a local runtime port while Chrome DevTools is open, even when FrilLens's panel is not selected. `bridge-broker.ts` routes bounded requests from the own Popup or Side Panel only, checking active tab and trusted ON intent; `quick-recorded.ts` checks current document origin/timeOrigin before and after reading HAR or exact loaded resources. Full Quick Mode merges image records with the DOM snapshot. It can also request a complete size-bounded recorded video for a selected DOM video. Both profiles and views share the local content and SVG pipeline. No background response cache. When recorded access is unavailable, only observed DOM URLs may use normal CORS reads or user-approved optional host fetch from the extension page. No debugger or server backend. DevTools keeps its own inspection session and uses the browser's recorded resources.

`entrypoints/popup` and `entrypoints/sidepanel` render the same `QuickAssetExplorer` with compact/expanded layout. The panel opens for the current browser window and follows its active tab; view state and object URLs are invalidated on tab switches. Both views listen for trusted session intent changes. They share the inspector implementation and existing intent, not the in-memory result cache. No new host grant is requested merely by switching tabs. `quick-access.ts` distinguishes a hidden tab URL from a known unsupported page. An explicit ON gesture can request the declared optional HTTP(S) site patterns when the hostname is hidden, then revalidates window/tab/origin before sending an origin-bound start message to the worker. Permission removal reconciles only stored detection intents.


## Acquisition and export

- `recorded-resource.ts` prefers a current-document HAR body and falls back to one unambiguous exact loaded resource. Network status, URL identity, time origin, and size are considered before accepting records. The bridge works while DevTools is open with another panel selected.
- `resource-reader.ts` implements bounded streamed reads and content validation. Quick Mode uses a previously granted exact host pattern where applicable, then ordinary credentialless page CORS. Full can first consult recorded bytes. Requesting a new optional grant remains a separate user action after an observed image read fails. DevTools may reuse an existing grant for an explicitly selected observed image. Native rendering, unverified downloads and validated export are independent of these source strategies.
- `native-download.ts` starts an explicit unverified Chrome image download from an eligible observed URL. The UI distinguishes request initiation from completion and interruption. Known invalid, restricted, modified or oversized images cannot use the unverified path.
- `media.ts` separates native video rendering from complete-file export. Complete-body export requires a bounded readable response or accessible local Blob, accepted container structure and Chromium metadata decode. Fragmented, encrypted, stream-only and unsupported files remain unavailable for export.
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
- Large media reports supported container inspection through EOF, incomplete input or unavailable inspection. In either Quick Mode view with a working picker, a user-selected file destination commits only after the Worker accepts the staged byte sequence through EOF. The existing badge still represents the complete-body verification path. Existing browser-native downloads keep their consent and URL restrictions. Known protected media, MIME contradictions and rejected exports cannot use that fallback.
- Batch ZIP writing uses a transferable writable stream. Where Chrome supports the save picker in the current view, it writes up to 1 GiB of input with a 2 MiB output overhead allowance. It prepares one immutable validated Blob at a time, writes its slices under backpressure, and commits only after ZIP32 finalization. Otherwise, Chrome downloads takes one bounded Blob per part (25 MiB input plus a 128 KiB output allowance). Archive input Blob references and the central directory remain bounded. No OPFS, service, or extra permission is required.
- GLB and glTF details show declared per-primitive vertex entries and triangle counts, topology, index types, sparse accessor presence and mesh-local accessor bounds where calculable. Renderer output, node transforms and compressed geometry are outside those counts. Raster details show estimates for one RGBA8 frame. Texture details estimate known Vulkan format allocations and HDR RGB32F memory. Explicit inspection still uses the browser-native preview and Copy image paths. GLSL and WGSL inspection reports declared workgroups in addition to existing static metadata. It never compiles or runs captured shaders.
- DevTools local GLB inspection reads at most 2 MiB of JSON and bounded chunk headers for files up to 256 MiB. It verifies declared layout and ranges without reading BIN bytes and labels the result metadata-only. Recorded model bodies remain bounded to 16 MiB. Local GLB rendering admits up to 32 MiB after checking scene depth, accessor expansion, textures, skeletons, animation channels, and instance workload.
- The lazy Three.js WebGL2 renderer uses a single active viewer per view. Geometry, scene depth and textures have separate admission limits. The loader resolves only browser-local, approved resources. Preview jobs release controls, animation frames, texture and geometry allocations, and temporary URLs. HDR uses a bounded bundled decoder and exposure display. KTX2 channel preview accepts 2D uncompressed RGBA8 and locally decoded ETC1S/UASTC Basis mip levels.
- Recorded TTF, OTF and WOFF fonts use Rust table, decompression and metadata limits. Preview registers a generated name in a script-disabled iframe and removes the font on closure. Unicode coverage is sampled and character axes are source metadata.
- GPU capture diagnostics display the duration between main-thread animation frames and instrumented call counts. Static shader inspection reports declarations without executing source or expanding preprocessing directives.

See [processing verification and measurements](ASSET_TESTING.md#worker-and-wasm-processing).


## Same Features, Different Layouts

Popup and Side Panel share `QuickAssetExplorer`, including the lazy Three.js renderer, inspection adapters, format admission and export policy. Layout controls responsive composition and scrolling. Runtime capability controls direct execution, permissions control resource access, budgets control workload, lifecycle controls ownership, and operation routing chooses the appropriate view. DevTools adds recorded resources and browser-specific inspectors.

The worker coordinates ON/OFF and one expiring operation offer per tab in trusted session storage. The isolated document observer assigns a generation and retains bounded URL metadata for both views. Handoff scope includes tab, window, top-level document, origin, route and observation generation. The observer generation changes when observation starts anew. Local operation revisions reject old async results. Discovery merges exact URLs in each view, and handoffs carry bounded digests of exact source references, never binary bodies. The destination resolves all transferred references against its current authorized discovery and consumes the offer once. A fresh action is required to start work. Search, filter, selection, camera and playback stay view-local. The preview background preference is shared.

The two views share small binary detail reports when their independently captured bytes have the same SHA-256, MIME type, document scope and metadata policy version. Each tab has 16 bounded cache slots in trusted session storage. Acquisitions and export verification still validate their own bytes. Source URLs, inferred sizes and prior reports confer no Verified status. Inline SVG, recorded bridge responses and view-owned binary caches follow their existing acquisition rules.

Ordinary operations execute directly. The initial 128 MiB routing target has no special cutoff. Up to 256 MiB the direct path is used when supported. Above 256 MiB of known work, Popup recommends Side Panel for streamed media inspection, transactional media saves and ZIP exports. Unknown size stays direct when supported. The 5/15-second targets remain design targets without a transfer-time predictor. Historical complete-body and Blob ZIP caps are budgets. A missing or context-rejected picker can require a handoff for the requested file-backed operation. Bounded ZIP parts are an explicit alternative. Eligible original HTTP(S) downloads go directly to Chrome after consent regardless of size. The views observe completion for requested Chrome download IDs. Each tab can retain up to 16 ID slots in browser-session storage for reattachment.

Workers, renderers and pending writable files belong to their originating view. A tab change, navigation, OFF, permission loss or view closure cancels dependent local work and releases its resources. Transactional cancellation aborts before the commit point. Chrome-owned HTTP(S) originals can continue after either view closes. Phase 4 uses an event-driven service worker and view-owned processing. There is no Offscreen Document, permanent processing host, keep-alive or persistent inspected-body store.

## Model and archive processing limits

- Stable same-origin HTTP(S) GLB ranges retain a strong ETag, exact sizes and Content-Range, bounded requests and deadline. A separate credentialless sequential read may return the header and up to 2 MiB of JSON from a declared GLB of up to 256 MiB. It cancels before reading the remainder and reports prefix-only coverage. Stable range results report layout and metadata coverage.
- Explicit website preview acquisition reads eligible observed same-origin GLB through EOF with chunks up to 1 MiB. The 28 MiB source cap plus 4 MiB of transfer reserve fits within the existing 32 MiB pending cap. It rechecks the exact acquired bytes and uses the existing render admission. DevTools local rendering keeps its 32 MiB source cap. Export and ordinary complete-body model reads keep the 16 MiB limit. Supported material, Meshopt, locally packaged Draco, and embedded Basis ETC1S/UASTC paths retain their existing bounds. Unsupported compressed KTX2 formats and general website glTF dependency acquisition remain outstanding.
- File-backed ZIP32 has a 1 GiB aggregate input limit and a 512 MiB cap for each streamed media input, 2 MiB overhead budget, and 200 entry limit. Both declared and unknown-length media entries are bounded and checked through EOF on the exact bytes passing into ZIP. Unknown lengths use the actual CRC32 and size in the data descriptor and central directory. Any streamed entry failure aborts the whole pending file. Bounded 25 MiB Blob ZIP parts remain available.

## Shared asset relevance policy

Popup, Side Panel, and DevTools Asset Inspector exclude HTTP(S) image references whose intrinsic dimensions are known to be exactly 1 × 1 and whose origin differs from the inspected top-level document. This is a relevance/privacy heuristic, not a malware verdict or proof of tracking. Known pixels are omitted from the Quick observer's ordinary URL budget; bounded document-scoped exclusions prevent timing history from replaying them. A late observer or native preview dimension update removes the candidate and prevents further automatic verification or original export. Initial unknown-size previews may already have initiated a request before dimensions become known. Same-origin pixels, local data/blob assets, small icons and extensionless images are retained; genuinely useful external 1 × 1 images may also be excluded. No URL keyword blocklist, new permissions or background requests are introduced. DevTools retains bounded raw recorded response metadata/readers separately from standalone assets, including exact recorded model dependencies. Known pixels do not receive standalone asset IDs, and late-confirmed pixels leave the asset registry and cache. Chrome's original Network/HAR records are unchanged. This filtering policy is independent of the presentation surface.

## Discovery, metadata, eligibility and preview

Keep the existing asset list, not a separate candidate UI. DOM and HAR observations supplement URL candidates with existing dimensions, normalized MIME and advisory decoded size; no new permissions or blanket HEAD requests. HAR content size takes precedence over identity Content-Length/bodySize fallbacks. Partial or compressed wire lengths are not complete decoded file sizes. The metadata bridge accepts advisory sizes up to 1 GiB independently of unchanged body read caps. Full Quick Mode refreshes existing recorded metadata on a bounded 10-second cadence while the authorized view is open. Both profiles update already observed CSS/image/media sizes from Resource Timing. Cross-origin timing restrictions may still prevent size observation. Known external single pixels and recorded non-asset image responses are excluded before standalone registration; DevTools scans before admitting queued network candidates and retains bounded raw readers for exact recorded model dependencies. Late-confirmed pixels are removed from the registry and cache. Unknown evidence is not by itself a reason to discard an asset; an unknown format with no other evidence waits for metadata or an explicit detail read. The bounded thumbnail queue verifies eligible images before rendering acquired bytes, with an unverified native fallback only when acquisition is unavailable. Known oversized advisory lengths prevent automatic thumbnails but do not change explicit acquisition or streaming limits. Existing local media, model and archive paths remain intact. MIME and size alone do not establish verification.

### Observed external fonts

A bounded Resource Timing scan recognizes actual CSS/link font loads by supported font suffix even when the browser withholds response status. Observed external GLB/glTF/HDR/KTX2 DOM references and bounded fetch/XHR/link timing candidates may be registered after Quick opt-in. An absent timing status is not verification. Explicit selected reads and visible-card thumbnail jobs use the existing bounded credentialless page CORS reader; no new host grants, recorded-only replay, or external large/range GLB reads are allowed. Quick Mode requires opt-in and a current document ID for external fonts. Full can use HAR MIME to identify extensionless fonts and prefer exact current-document recorded bytes within the existing 5 MiB limit. Both profiles use the existing credentialless CORS read for eligible page-observed font URLs. A network-only record never causes a new URL request. External stylesheet fetching, new host grants, and local system-font extraction are not introduced. The existing font parser and isolated preview remain mandatory; observed metadata is not verification.

### Admission of unresolved HTTP references

Unknown external HTTP references with no supported inferred format, intrinsic image dimensions or positive observed response size remain only in existing bounded observation/HAR metadata, not in the standalone asset registry. No ID, automatic read, native preview or download is assigned to these references. New DOM dimensions, recorded MIME or observed size can subsequently admit an asset, subject to the same pixel and non-asset exclusions. The rule does not depend on URL names and does not discard same-origin extensionless endpoints, confirmed external images, local blobs or supported fonts/models/media. Some genuine external resources without any exposed metadata may not be listed until passive evidence becomes available; no additional request is made just to classify them. The existing native Network view remains unchanged.

HTML/XHTML navigation URLs are excluded from standalone image discovery, including empty/self-referential image attributes and observed navigation MIME. Actual image documents and distinct same-origin dynamic image endpoints remain supported. If acquisition of an unknown HTTP asset later supplies explicit non-asset MIME on a successful response, remove its standalone entry rather than retaining a false image or retrying its preview. The original Network records are unchanged.

### Static advanced thumbnails

Popup and Side Panel own one lane shared by font, model and texture cards. Admission requires ON, a current document and observed resource, a visible or near-visible card, and a positive known size up to 5 MiB. The page-observed font and opted-in CDN model/texture CORS exceptions allow unknown size with the same byte cap. Actual bytes are bounded during acquisition and counted in the session budget. An existing exact validated Blob can be reused. New automatic model and texture reads are credentialless, redirect-rejecting and limited to page-observed URLs; observed CDN resources use CORS without new host grants. They skip the explicit large-GLB reader and recorded-only sources.

The store holds up to 8 MiB of 192 × 112 PNGs per view and up to 128 KiB per image. Document reset clears the store. Monotonic session IDs identify exact source variants and keys include revision, format and rendering settings. Eviction revokes the URL and updates mounted cards. Visibility, document or revision changes cancel work. The lane waits for active reads and decoders to settle before proceeding. Format placeholders cover unsupported assets and failed thumbnails without changing asset trust.

Model thumbnails use the Worker structural inspection and render-admission pipeline. The thumbnail profile caps accessor allocations at 12 MiB, embedded textures at 4 million pixels, scene nodes at 512, draw calls at 256 and submitted vertex/index counts at 500,000. Other explicit admission checks still apply. Local Three.js renders one framed, transparent three-quarter view. It releases materials, geometry, textures, image bitmaps, skeletons, temporary URLs and its WebGL context. The interactive view waits for the thumbnail lane before creating a context. Fonts continue to sample only parser-reported glyphs in a temporary script-disabled document. Radiance HDR uses complete payload validation, the local HDR decoder and the existing exposure-zero tone mapping. The KTX2 path selects one validated uncompressed 2D RGBA8 mip, with at most 2 million decoded pixels and 4,096 pixels per axis. Alpha and source aspect ratio survive Canvas 2D downscaling.

### Image sequences

The public views derive groups from current-session observed HTTP(S) static PNG, JPEG and WebP frames after an exact acquired Blob passes signature, dimensions, animation and browser decode checks. Group candidates require one varying numeric token, stable surrounding text, identical source origin, directory, query variant, raster format and dimensions, and at least four distinct indices. Duplicate indices and overlapping candidates are ambiguous. The multi-token `render_720_720_0_20_0.png` pattern can be a rotation candidate. Explicit names such as `angle` or `rotate` support complete angular coverage only when equal intervals close the circle and each angle is within 0–359°. Generic or partial groups clamp navigation at the endpoints.

A sequence references original assets without changing the physical asset list. The viewer loads requested frames from the session, discards obsolete work, and retains at most three derived previews totaling 1.5 MiB under the shared session budget. Sequence ZIP uses the existing reviewed batch and file-backed or bounded-part output. It revalidates original bytes in frame order. Handoffs include ordered source digests and bounded group metadata, with fresh approval in the destination view. The internal DevTools layout keeps its existing font cards and feature set.

### Toolbar detection indicator

The toolbar action shows a grayscale version of the packaged brand icon when Quick Mode detection is OFF and the original color icon when its tab-scoped intent is ON. The background worker sets the default grayscale icon at initialization and updates individual tabs only after serialized detection transitions. Two small local icons are decoded once per worker, preserving transparency, with transient OffscreenCanvas surfaces (no offscreen document). Navigation, permission loss and failed activation follow existing detection reconciliation. This is a cosmetic indicator, not a verification or Safe-mode badge. No new permissions or runtime network requests to websites are introduced. If cosmetic rendering fails, detection still functions; the manifest retains the original color icon until initialization completes.
### Safe asset mode

All asset inspector views start with Safe enabled. It hides assets whose existing trust classification is Unsafe, not Unverified, without changing raw observations or verification. The current visible selectable list determines the batch denominator, selected assets, and select-all input. Prune missing/unsafe selected IDs as trust changes; do not restore discarded selections when Safe is disabled. Close hidden website detail views and invalidate stale handoffs. Explicit local file detail remains available. Safe is view-local and resets ON on a new view. Existing Verified-only consent remains a separate, stricter export policy; Safe also excludes unsafe review results and rejects a newly sanitized streamed entry; existing restricted entries are already rejected by the export policy. An in-flight batch may be cancelled when an asset becomes unsafe; accepted browser downloads cannot be recalled. All mode permits existing diagnostic/sanitized export workflows, not unsafe execution or permission escalation.

Explicit model views admit raster-only texture sets up to 24 million source pixels (approximately 92 MiB RGBA before mipmaps). The automatic 4 million cap and mixed/Basis 16 million explicit cap remain unchanged. The same structural preflight validates transmission, volume, sheen, specular and anisotropy factors and local texture references. Unknown extensions and external dependencies remain disallowed for rendering.
