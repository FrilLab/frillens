# Privacy

This policy describes the unpublished Asset Explorer development version.

When the user explicitly starts inspection in the DevTools panel, FrilLens examines image request metadata from the inspected tab's current document and subsequent requests. It also scans the top document's image and computed CSS background references and inline SVG markup when started or manually rescanned. It temporarily retains up to 200 displayed assets, 200 additional unmatched DOM references, URL deduplication keys, projected metadata, opaque DevTools response readers and inline SVG source (up to 256 KiB per item / 2 MiB total) in memory only. File names exclude query strings and fragments. FrilLens does not read request headers, cookies, request bodies or unrelated browsing history. DevTools inspection does not request host access or replay network requests.

Selecting a network asset or loading a visible SVG thumbnail reads its existing response body through DevTools for local validation and preview. If missing, an exact observed image URL may be matched to an existing current-page resource and read via getContent. No new HTTP request is issued. SVG assets are decoded in memory, rendered via local Blob URLs in `<img>` elements, and checked against the export security policy before download; no captured markup is executed. Download is a separate explicit action for resources the user has permission to save. Stopping, navigation, panel destruction or a 10-minute timeout clears inspection data and revokes preview URLs. Same-origin navigation resumes only within the original ten-minute deadline; cross-origin navigation stops inspection. Files explicitly downloaded by the user are not deleted.

No account, analytics, remote transmission or persistent browsing storage is used. Future permissions and data handling changes require documentation and review before release.

Questions: [repository issues](https://github.com/FrilLab/frillens/issues). Do not post private data.

## Additional inspector capabilities (development)

Data URL strings and validated image bytes are bounded and held in memory only. An observed same-origin Blob URL is read in the inspected top document for explicit selection, batch preparation or user-initiated visible Quick Mode previews. A short-lived page-local job is polled, aborted and removed; no HTTP URL is requested. Quick Mode popup uses `activeTab` and `scripting` when the user explicitly scans an HTTP/HTTPS page; see Visual Popup previews below for the request and opt-in policy. Model inspection reads recorded GLB/glTF bodies and KTX2/HDR headers and projects metadata; references are never fetched automatically. Element and Motion inspection read bounded visual styles, custom properties, inherited typography/color, and CSS/WAAPI animation timing from the active document, excluding page text, form values, identifiers or URL-bearing styles. Shader and GPU inspection collect bounded plain-text shader metadata and optional, explicitly initiated, reversible runtime counters/source only while active; all data and hooks are cleared on stop, navigation, timeout, or view close. Prepared ZIP and export data are temporary and released on cancellation, selection change, stop or view exit. Explicitly saved files are controlled by the user.

## Visual Popup previews

After an explicit scan, visible image cards load bounded local thumbnails with at most two thumbnail jobs in progress. Same-origin HTTP reads may make an unauthenticated request. An explicit ON switch permits ordinary CORS-allowed requests for observed image URLs only; no credentials, referrers, redirects, additional permissions or bypass. Blocked responses remain unavailable. Thumbnails are temporary local object URLs, released on removal/close. Originals are still validated before download.

ON starts same-origin and ordinary CORS external image previews for the approved tab. Closing the Popup releases previews but retains tab-scoped detection intent; OFF clears session data and discards outstanding results. Already-started requests may finish or time out. No host access or credentials are added.

Inline SVG inspection also records bounded root color/fill/stroke and measured bounds where available. Reconstructed variants and their original source remain temporary in-memory data subject to the existing combined inline budget. No external sprite references are fetched during resolution.

Inline SVG snapshots may additionally include bounded descendant visual properties and limited numeric animation keyframes. They remain local and temporary; no stylesheet source, private page values, external resources or page execution is collected for this reconstruction.

## Tab-scoped detection

The `storage` permission stores only the enabled tab ID and approved origin in browser-session storage (not persistent local storage). While enabled, a bounded isolated-world observer retains up to 200 image/poster HTTP(S) URL references, including image Resource Timing entries, in that document's memory for up to 30 minutes. No image body, cookie, request header, shader source or browsing history is collected by the background worker. The observer does not make requests. Popup reopening or Refresh can renew observation and read visible previews using the existing credentialless CORS policy. OFF, document exit, expiry and tab removal clear relevant state; cross-origin navigation requires a new ON action. CSS backgrounds and inline SVG are collected by the existing on-demand scan only. DevTools does not gain background network response access.
