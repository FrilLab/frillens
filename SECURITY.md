# Security policy

FrilLens is an unpublished development version. Report issues against the latest main commit; no production version is supported yet.

Use [private vulnerability reporting](https://github.com/FrilLab/frillens/security/advisories/new) when enabled. Otherwise open a public issue requesting a private contact route without disclosing exploit details. Include the affected revision, browser version, impact and synthetic reproduction. Never share credentials, private page data or signed URLs. Coordinate disclosure before publishing details.

## Security boundary

- No broad host access, debugger permission, content scripts or persistent background collection in Asset Explorer.
- Inspection must be explicitly initiated, scoped to the inspected tab, bounded in size and duration, and stopped on navigation or close as applicable.
- Treat inspected page data as untrusted. Render source as text; do not execute captured code or remote code in extension contexts.
- Do not collect cookies, authorization headers, passwords, session tokens, private request bodies or unrelated browsing history.
- No access-control or DRM bypass; no remote transmission by default. Review each permission change and export path.
- Use synthetic or appropriately licensed fixtures. Follow [FrilLab Engineering Standard](https://github.com/FrilLab/Engineering-Standard).

See [PRIVACY.md](PRIVACY.md).

## Asset Explorer controls

- Network bodies are accepted only for supported image MIME types from successful HTTP(S) GET requests, excluding partial responses and URLs containing embedded credentials. In DevTools, DOM URL-only candidates are metadata inferred from known image extensions and never fetched.
- Current-document time boundary, 200 resource maximum, 10-minute session, clear on stop/navigation, no network replay.
- Read network response bodies only after selection; known size up to 5 MiB, post-read size and format-signature checks. Size limits are not proof of safe decoded dimensions.
- Render previews with an image element and local object URL; never use captured HTML/SVG as extension markup. SVG preview/export accepts only a narrow static element/attribute subset, no DTD, scripts, external references or CSS; unsupported SVG remains metadata only.
- Download only explicitly selected, validated and successfully decoded images. No URL query/fragment in file names. No authentication or DRM bypass.

## DOM discovery controls

- Fixed bundled read-only DevTools expression, no interpolation of page data or user code, no page event hooks, no persistent injection. The page context can be hostile; validate every returned field and bound result sizes before use.
- Top document only, maximum 3,000 scanned elements, 200 URL candidates and 60 inline SVG candidates per scan. Only validated static SVG is retained, with a 64 KiB per-item and 1 MiB session limit. SVG source is displayed as text, not HTML.
- No form values, cookies, credentials or whole-document HTML capture. DevTools performs no DOM/CSS URL replay or remote loading of previews. DOM URL references without an available recorded response are metadata only. No new host or debugger permissions.

## Additional inspector controls

- Data URLs: image MIME allowlist, 128 KiB encoded per item, 1 MiB local reference budget, validation of decoded bytes.
- Blob URLs: observed rendering reference, strict HTTP-origin blob syntax and same document origin check; bounded stream (5 MiB), temporary page-local job, timeout and cleanup. The inspected page context is untrusted; validate all returned bytes again. No remote HTTP replay.
- ZIP: sequential validation, at most 20 files / 25 MiB; flat unique names, stored entries only, cancellation and temporary object URL cleanup.
- GLB/glTF: bounded structural metadata parsing, version/length/chunk/index/buffer checks, no renderer or external URI fetch. This is not complete glTF schema validation.
- KTX2/HDR textures: header-only dimension/format parsing, bounded to 5 MiB; no GPU decompression.
- Element inspector: fixed read-only expression, bounded allowlisted visual properties, custom properties, parent inherited styles, and matching declarations, no input values, text or URL-bearing styles. Code is rendered as text; no automatic execution or original source recovery.
- Quick Mode popup: uses `activeTab` and `scripting` permissions only upon explicit user initiation on HTTP/HTTPS pages. Same-origin resources are read with `credentials: "omit"` after explicit scan or selection/export; external previews require the explicit ON action and ordinary CORS (see below).
- Motion inspector: read-only CSS/WAAPI inspection via `getAnimations()` and accessible stylesheets; no page mutation.
- Shader inspector: MIME/path-hinted network shaders and `<script>` shader tags parsed as bounded plain text (up to 256 KiB each / 2 MiB session); optional page-scoped runtime `shaderSource`/`createShaderModule` hook is off by default, explicitly initiated, 2-minute TTL, reversible, and uninstalled on stop/navigation.
- GPU inspector: read-only canvas scan never creates rendering contexts; optional rAF timing measures main-thread cadence only; opt-in draw/resource counter capture is explicitly initiated, 15s / 120-frame cap, reversible, and uninstalled on stop/navigation without copying buffer/texture bytes.

## Visual Popup preview controls

Thumbnail reads are user-initiated by ON and limited to visible items with two concurrent thumbnail jobs, the existing body-size limits, and reduced raster thumbnails. Original SVG is validated before rendering, never injected as markup. External image requests are a explicit session ON action, obey normal page CORS, omit credentials and referrers, reject redirects and are restricted to observed URLs from the inspected document. No permission changes. Actual browser verification of CORS, lifecycle and preview failure cases is required.

Static SVG validation accepts ordinary presentation attributes, comments, local patterns/markers and a bounded inline CSS declaration allowlist. Active SVG, external references, DTD and foreignObject remain prohibited. Popup ON explicitly starts ordinary CORS reads, OFF invalidates their results.

Inline SVG resolution uses detached XML nodes only, validates both original and reconstructed markup, bounds results to 60 variants and 1 MiB combined source budget, rejects missing/ambiguous local IDs, cycles and excessive reference expansion. No external SVG fetch or execution is introduced. Root visual hints are validated as bounded colors and numeric bounds; unsupported active or complex markup remains excluded.

Computed SVG presentation data is allowlisted, bounded and revalidated. Only local fragment URLs are accepted. The SVG validator permits a narrow finite numeric animate subset with fixed attributes and no event timing, href, URL animation, arbitrary CSS or code. Other active content remains prohibited. Capture respects reduced-motion preference and does not mutate the inspected page.

The SVG validator accepts a bounded subset of local filter primitives and mask/blend properties. Filters have count, region, blur and primitive limits; external references, feImage, filter inheritance, event handlers and arbitrary CSS remain prohibited.
