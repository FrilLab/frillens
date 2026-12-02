# Security policy

FrilLens is an unpublished development version. Report issues against the latest main commit; no production version is supported yet.

Use [private vulnerability reporting](https://github.com/FrilLab/frillens/security/advisories/new) when enabled. Otherwise open a public issue requesting a private contact route without disclosing exploit details. Include the affected revision, browser version, impact and synthetic reproduction. Never share credentials, private page data or signed URLs. Coordinate disclosure before publishing details.

## Security boundary

- No required broad host access, debugger permission, manifest content scripts or unattended background response-body collection in Asset Explorer. Quick Mode opt-in is tab/origin scoped with an isolated-world bounded URL observer.
- Inspection must be explicitly initiated, scoped to the inspected tab, bounded in size and duration, and stopped on navigation or close as applicable.
- Treat inspected page data as untrusted. Render source as text; do not execute captured code or remote code in extension contexts.
- Do not collect cookies, authorization headers, passwords, session tokens, private request bodies or unrelated browsing history.
- No access-control or DRM bypass; no remote transmission by default. Review each permission change and export path.
- Use synthetic or appropriately licensed fixtures. Follow [FrilLab Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

See [PRIVACY.md](PRIVACY.md).

## Asset Explorer controls

- Network bodies are accepted for supported image MIME types (plus ambiguous `text/plain`, `application/xml`, `text/xml`, `application/octet-stream`, or empty MIME on `.svg` / sniffed image content) from successful HTTP(S) GET requests, excluding partial responses and URLs containing embedded credentials. In DevTools, known-format observed DOM URLs may be read from the exact current-page resource via getResources/getContent; they are never fetched again.
- Current-document time boundary, 200 resource maximum, 10-minute session, clear previous document on navigation, resume same-origin within original deadline, stop on cross-origin, no network replay.
- Read network response bodies only after selection; known sizes up to 5 MiB (and unknown HAR sizes read up to 5 MiB post-read), with UTF-8/BOM decoding, raster signature checks, and XML/SVG parsing. Size limits are not proof of safe decoded dimensions (decoded pixel limit: 40 MP).
- Render previews in an `<img>` element with a typed local Blob URL; never inject captured SVG/HTML via `innerHTML`, `dangerouslySetInnerHTML`, `iframe`, `object`, or `embed`.
- Separate preview compatibility from standalone export security: SVG export policy is enforced via `DOMPurify` (SVG + SVG Filters profiles with explicit hooks), `css-tree` AST CSS validation, DTD/XXE/PI rejection, animation target/timing restrictions, reference cycle/expansion bounds, and visual equivalence verification (offering non-tainted `.png` fallback when sanitization alters appearance, or `Export restricted`).
- Download only explicitly selected, validated, and export-policy-approved images. No URL query/fragment in file names. No authentication or DRM bypass.

## DOM discovery controls

- Fixed bundled read-only expression (`collectDocumentAssets`), no interpolation of page data or user code, no page API monkey patches. Quick Mode may install the explicit opt-in isolated-world URL observer described below. The page context can be hostile; validate every returned field and bound result sizes before use.
- Size and memory budgets: read network/blob image bodies up to 5 MiB (models up to 16 MiB), enforcing a session-wide 32 MiB retained cache, 16 MiB concurrent pending-read reserve, and 4 concurrent read slots (`SessionResourceBudget`) with pre-decode raster header dimension checks (`16,384` px max dimension, `40 MP` max decoded pixels) to mitigate decompression bombs.
- Top-document, open Shadow DOM, and accessible same-origin `<iframe>` scan up to 3,000 shared elements, 200 URL candidates and 60 inline SVG candidates per scan. Cross-origin frames and closed shadow roots are never traversed. Inline SVGs are bounded to 256 KiB per item and 2 MiB per session, rendered via isolated Blob `<img>` and shown as plain text, never extension HTML.
- No form values, cookies, credentials or whole-document HTML capture. DevTools performs no DOM/CSS URL replay or remote loading of previews. DOM URL references without an available recorded response or exact loaded page resource remain unavailable. No required host or debugger permissions.

## Additional inspector controls

- Data URLs: image MIME allowlist, 128 KiB encoded per item, 1 MiB local reference budget, validation of decoded bytes.
- Blob URLs: observed rendering reference, strict HTTP-origin blob syntax and same document origin check; bounded stream (5 MiB), temporary page-local job, timeout and cleanup. The inspected page context is untrusted; validate all returned bytes again. No remote HTTP replay.
- ZIP: sequential validation, flat generic batch (at most 20 files / 25 MiB, per-file failure reporting) separated from dedicated glTF package ZIP (`createStructuredZip`, up to 64 files / 32 MiB, validating safe relative paths and rejecting `..`, percent-encoded traversal, leading slashes, Windows reserved names, and case-insensitive path collisions). Temporary object URLs use deterministic `ObjectUrlRegistry` cleanup.
- GLB/glTF: bounded structural integrity validation (container/chunk ordering, bufferView/accessor/stride/sparse offsets, primitive references, required extensions, explicit `structural` vs `incomplete_dependencies` vs `unsupported_extension` coverage), recorded-only dependency resolution (`.bin` & images, zero external fetch), embedded signature-checked extraction, and up to 16 MiB per model. No GPU renderer or Draco/Meshopt decompression.
- KTX2/HDR textures: container, level-index offset/byteLength arithmetic (uint64-safe), DFD/KVD/SGD range checks, and HDR resolution orientation / RLE scanline bounds validation (`validated_payload` vs `header_only` vs `truncated`), bounded to 5 MiB; no GPU decompression.
- Element inspector: fixed read-only expression, bounded allowlisted visual properties, custom properties, parent inherited styles, `@layer`/`@container`/nested matching declarations, and SVG security pipeline enforcement; no input values, text or URL-bearing styles. Code is rendered as text; no automatic execution or original source recovery.
- Quick Mode popup: uses `activeTab` and `scripting` upon explicit user initiation on HTTP/HTTPS pages. Same-origin resources are read with `credentials: "omit"` after explicit scan or selection/export; external previews require explicit ON and use recorded DevTools bodies first, then ordinary CORS or an explicitly granted optional host (see below).
- Motion inspector: read-only CSS/WAAPI inspection via `getAnimations()` and accessible stylesheets; no page mutation and no automatic monkey-patching of arbitrary JS animation libraries (GSAP/rAF/Three.js).
- Shader inspector: MIME/path-hinted network shaders and `<script>` shader tags parsed as bounded plain text (up to 256 KiB each / 2 MiB session); optional page-scoped runtime `shaderSource`/`createShaderModule` hook uses transactional installation, UUID ownership tokens, descriptor-preserving top-most uninstallation, 2-minute TTL, and idempotent teardown on stop/navigation.
- GPU inspector: read-only canvas scan never creates rendering contexts; optional rAF timing measures main-thread cadence only; opt-in draw/resource/compute/indirect counter capture uses transactional UUID-owned installation, 15s / 120-frame cap, context-loss tracking, and descriptor-preserving cleanup on stop/navigation without copying buffer/texture bytes.

## Visual Popup preview controls

Thumbnail reads are user-initiated by ON and limited to visible items with two concurrent thumbnail jobs, the existing body-size limits, and reduced raster thumbnails. Original SVG is validated before rendering, never injected as markup. External image requests are a explicit session ON action, obey normal page CORS, omit credentials and referrers, reject redirects and are restricted to observed URLs from the inspected document. The `storage` permission is used only for trusted session opt-in state. Actual browser verification of CORS, lifecycle and preview failure cases is required.

SVG security policy uses locally bundled `dompurify` and `css-tree` alongside explicit checks for DTD/XXE, non-XML processing instructions, `<script>`, `on*` handlers, `<foreignObject>`, `xml:base`, unsafe namespaces, external `url(...)`/`href`/`@import`/`@font-face`, CSS escape sequences, unsafe `<animate>`/`<set>` targets or event timings, and reference cycles/expansion (`10,000` node expansion, `10,000` elements, `128` depth, `64` filters, `512` filter primitives, `1 MiB` embedded raster data). Non-reconstructed standalone SVGs preserve original bytes and safe leaf filenames when passing export policy.

## Tab-scoped Quick Mode observation

A user ON action grants current-tab access through activeTab; trusted storage.session retains only tab ID and approved origin, not asset URLs or bytes. The event-driven MV3 worker handles same-origin document completion, tab closure and origin changes, and accepts control messages only from its own Popup or Side Panel. No required host permissions or webRequest. The isolated observer uses bounded DOM image/poster scans, image load events and image Resource Timing entries, retaining at most 200 HTTP(S) URLs / 512 KiB of URL characters per document. It never fetches or reads response bodies. OFF, pagehide and a 30-minute per-document expiry clear observers and URL memory; reopening/refreshing an enabled Popup renews an expired window. Cross-origin navigation or failed injection disables intent; no automatic grant acquisition. Current CSS and inline SVG are rescanned only in Popup. DevTools retains its no-replay policy; explicit Shader/GPU hooks are unchanged.

DevTools image fallback reads only an exact normalized previously observed HTTP(S) URL from the current page resource list, rejecting ambiguous matches, limiting lookup to 5,000 entries and 5 seconds, and body read to 10 seconds per attempt. No request replay, script execution or permission change. Chrome callback APIs return whole response strings, so unknown-size allocation cannot be prevented by the extension; content length, decoded byte and image/SVG security limits remain enforced. Failed reads are distinguished from SVG validation failures.

## Recorded resource bridge and optional host access

Quick Mode ON may ask the open DevTools entrypoint for the current document's existing image HAR records or exact loaded resource. The worker routes only own Popup or Side Panel messages to its own DevTools port for the same active tab, approved origin and matching document timeOrigin. No background response cache, credentials, request headers, private request bodies, arbitrary proxy or logging. Replies are bounded to 200 URLs / 512 KiB characters or one 5 MiB image body (base64 cap), up to four pending requests, with timeouts and invalidation on OFF/navigation/removal. The popup independently validates image format, dimensions and SVG export safety. Network-only candidates are recorded-only for automatic previews and validated reads; an explicit unverified original download is a separate browser action. DevTools UI cannot be opened by the extension. If ordinary page CORS fails for a discovered external DOM image, a user gesture may request the specific HTTP(S) scheme and hostname via optional_host_permissions. Chrome grants host patterns (all paths and ports for that host), not a single file. Granted access may persist until revoked in Chrome extension settings. Recheck permission before a bounded extension-page read, omit credentials/referrers, reject redirects; no automatic permission prompt, no authentication replay. Existing ON and current-document checks remain in effect. No debugger permission.

## Native previews and original downloads

Quick Mode ON permits lazy img-only previews for observed DOM HTTP(S) image references without requiring CORS or body access. Browser-managed requests may use cookies and redirects; referrers are suppressed. SVG scripts do not run in image mode; no external markup injection. Direct image loads cannot enforce a byte cap before browser decoding, so the existing pixel limit is checked after load; failure falls back to bounded validated reads. The downloads permission enables explicit unverified original URL downloads for observed DOM or recorded image candidates in the current active scan, with a save dialog, sanitized leaf name when available, no custom headers and no automatic opening. Known invalid/restricted/oversize resources cannot use this action. Chrome controls cookies, redirects, response content, and download safety; this path is not a validated export and a download ID does not prove completion. Validated export and ZIP remain unchanged. No new required host permissions.

## Shared Quick Mode views

Side Panel and Popup share the same component and inspector adapter, but have independent ephemeral read caches. The sidePanel permission opens the panel on an explicit click and grants no additional site access. Active-tab changes, navigation, OFF, and tab removal invalidate view results; session storage changes synchronize existing intent. Only exact own popup.html or sidepanel.html senders may request detection or recorded bodies. A new tab without activeTab access requires an explicit toolbar invocation. No automatic host permission or DevTools opening.
