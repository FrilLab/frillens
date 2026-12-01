# Privacy

This policy describes the unpublished Asset Explorer development version.

When the user explicitly starts inspection in the DevTools panel, FrilLens examines image request metadata from the inspected tab's current document and subsequent requests. It also scans the top document's image and computed CSS background references and bounded static inline SVG markup when started or manually rescanned. It temporarily retains up to 200 displayed assets, 200 additional unmatched DOM references, URL deduplication keys, projected metadata, opaque DevTools response readers and validated inline SVG source (at most 1 MiB total) in memory only. File names exclude query strings and fragments. FrilLens does not read request headers, cookies, request bodies or unrelated browsing history. It does not request host access or replay network requests.

Selecting a network asset reads its existing response body through DevTools for local validation and preview. Inline SVG is validated when collected, shown as an image and selectable source text only; no captured markup is executed. Download is a separate explicit action for resources the user has permission to save. Stopping, navigation, panel destruction or a 10-minute timeout clears inspection data and revokes preview URLs. Files explicitly downloaded by the user are not deleted.

No account, analytics, remote transmission or persistent browsing storage is used. Future permissions and data handling changes require documentation and review before release.

Questions: [repository issues](https://github.com/FrilLab/frillens/issues). Do not post private data.

## Additional inspector capabilities (development)

Data URL strings and validated image bytes are bounded and held in memory only. An observed same-origin Blob URL is read only on selection or explicit batch preparation, in the inspected top document. A short-lived page-local job is polled, aborted and removed; no HTTP URL is requested. Quick Mode popup uses `activeTab` and `scripting` only when the user explicitly clicks Inspect tab on an HTTP/HTTPS page; same-origin images are read without credentials (`credentials: "omit"`) only on explicit selection/export, while cross-origin resources remain metadata-only. Model inspection reads recorded GLB/glTF bodies and KTX2/HDR headers and projects metadata; references are never fetched automatically. Element and Motion inspection read bounded visual styles, custom properties, inherited typography/color, and CSS/WAAPI animation timing from the active document, excluding page text, form values, identifiers or URL-bearing styles. Shader and GPU inspection collect bounded plain-text shader metadata and optional, explicitly initiated, reversible runtime counters/source only while active; all data and hooks are cleared on stop, navigation, timeout, or view close. Prepared ZIP and export data are temporary and released on cancellation, selection change, stop or view exit. Explicitly saved files are controlled by the user.

## Visual Popup previews

After an explicit scan, visible image cards load bounded local thumbnails with at most two thumbnail jobs in progress. Same-origin HTTP reads may make an unauthenticated request. A separate external-preview action permits ordinary CORS-allowed requests for observed image URLs only; no credentials, referrers, redirects, additional permissions or bypass. Blocked responses remain unavailable. Thumbnails are temporary local object URLs, released on removal/close. Originals are still validated before download.
