# Network Metadata Discovery — Capability Evaluation & Optional `chrome.webRequest` Proposal

> **Status:** Architecture evaluation & review gate. **Not activated in production.** No manifest permissions (`webRequest`, broad host permissions) or runtime network observers have been added.

## 1. Evaluation of Current Browser-Observable Signals

Before considering any privileged network API, FrilLens evaluates what is already observable in Quick Profile using only `activeTab`, `scripting`, and optional per-origin HTTP(S) host permissions:

| Signal Source | What It Reliably Observes | Verified Gaps (Measured in Synthetic Media Test Lab) |
| --- | --- | --- |
| **DOM (`<video>`, `<audio>`, `<source>`, `srcObject`)** | Element presence, `currentSrc`, `<source type>`, `duration`, `videoWidth`/`videoHeight`, `poster`, `mediaKeys`, `encrypted` events, `srcObject` presence. | MSE players (`HLS.js`, `DASH.js`, `Shaka`, `Video.js`) bind `blob:` URLs to `<video>`, hiding the manifest URL from the DOM. |
| **Resource Timing (`PerformanceResourceTiming`)** | Same-origin & CORS/TAO-permitted URLs, `initiatorType`, `responseStatus` (same-origin/CORS), `decodedBodySize` (same-origin/TAO), and `contentType` (Chromium). | 1. **MIME minimization:** Chromium minimizes `application/dash+xml` to `application/xml` in Resource Timing.<br>2. **Cross-origin TAO withholding:** Without `Timing-Allow-Origin`, `decodedBodySize`, `responseStatus`, and `contentType` may be `0` or empty.<br>3. **No `Content-Disposition` or `Content-Range` headers.**<br>4. **Opaque cross-origin iframes:** Top-document Resource Timing does not include child-frame subresources. |
| **Bounded Same-Origin Frame Diagnostics (`#162` / `#163`)** | Accessible same-origin `<iframe>` elements, skipped cross-origin frame counts, and view-owned independent `FrameDiagnosticScope` cancellation. | Cross-origin iframes cannot be inspected without explicit browser host authorization for that child origin. |
| **Cooperative Player Diagnostics (Test Lab / Opt-In)** | Aggregate `{ httpBytes, peerBytes }` transport counters and MSE confirmation from owned test players. | Only available from explicitly cooperative pages; never available for arbitrary third-party players. |
| **Full Profile DevTools Bridge** | Exact HAR metadata & recorded bodies while DevTools is open. | Not shipped in Quick Profile; requires DevTools to be open. |

### Sufficiency Assessment

For **80%+ of authorized web media** (same-origin or CORS-configured progressive MP4/WebM/audio, extensionless progressive media via bounded 64 KiB prefix resolution, and HLS/DASH manifests with standard MIME or path tokens), **DOM + Resource Timing + bounded prefix/manifest validation is already sufficient** without adding `webRequest`.

The primary legitimate discovery gaps that remain are:
1. **Cross-origin extensionless manifests without `Timing-Allow-Origin`** where Resource Timing strips `contentType` and the URL path has no `.m3u8`/`.mpd` suffix or `dash`/`mpd`/`manifest` token.
2. **HTTP 401/403 vs. 200 status distinction** on cross-origin resources before a user explicitly attempts inspection.
3. **`Content-Disposition` filename hints** for extensionless progressive downloads.

---

## 2. Optional `chrome.webRequest` Architecture Proposal (Review-Gated)

If maintainers later approve closing the gaps above, `chrome.webRequest` should be implemented strictly as an **advisory, metadata-only, view-scoped observer**:

### 2.1 Strict Design Invariants

- **Explicit user activation only:** Listener attaches only when Quick Mode is explicitly toggled **ON** for the active tab, and detaches immediately on **OFF**, tab close, navigation away from origin, permission revocation, or view/session expiry (30-minute hard cap).
- **Least-privilege scope:** Filter strictly to `{ tabId: activeTabId, types: ["xmlhttprequest", "media", "other"] }` on explicitly authorized origins. Never attach globally across all tabs or background browsing.
- **Metadata-only (`onHeadersReceived` without `blocking`):**
  - Read only safe response metadata: `statusCode`, `frameId`, `documentId`, `content-type`, `content-length`, `content-range`, and sanitized `content-disposition` filename token.
  - **Never** use `webRequestBlocking` or modify/cancel/redirect requests.
  - **Never** read request/response bodies.
  - **Never** collect `Cookie`, `Set-Cookie`, `Authorization`, `Proxy-Authorization`, or custom auth headers.
  - **Never** log or persist signed query parameters, tokens, or browsing history.
- **Bounded, ephemeral memory:** Store at most 100 header metadata records per active tab in ephemeral memory (cleared on navigation, OFF, and Service Worker idle/restart).
- **Advisory only:** Observed headers populate `MediaEvidence` with `provenance: ["resource"]` and `confidence: "advisory"`. They **never** auto-promote arbitrary `fetch`/`XHR` responses into downloadable candidates, never override protection/EME signals, and never bypass existing origin/CORS/validation checks.

### 2.2 Required Permissions & Chrome API Limitations

- **Manifest permission:** `"webRequest"` (or `"optional_permissions": ["webRequest"]` so Quick Profile users who do not need cross-origin header metadata never grant it).
- **Host permissions:** `chrome.webRequest.onHeadersReceived` only fires for URLs matching granted host permissions. Without broad host permissions, it only sees origins the user has already explicitly granted via optional host permissions (which aligns with FrilLens's least-privilege policy!).
- **MV3 Service Worker lifecycle limitation:** Because MV3 Service Workers terminate when idle, an active `webRequest` listener cannot rely on in-memory state across restarts; tab opt-in intent must remain in `chrome.storage.session`, and ephemeral metadata must be discarded cleanly on restart without keep-alives.
- **No WebRTC / MSE visibility:** `chrome.webRequest` does not observe WebRTC DataChannels, `RTCPeerConnection` media tracks, or `SourceBuffer` appends — which is appropriate because FrilLens intentionally does not intercept peer traffic or decrypted buffers.

### 2.3 Privacy & Chrome Web Store Disclosure Impact

Activating `webRequest` in production would require:
1. Explicit maintainer security review and sign-off.
2. Updating `PRIVACY.md` and Chrome Web Store permission justifications to explain why `webRequest` is requested (optional, active-tab metadata-only `Content-Type`/`Content-Length` observation during explicit Quick Mode ON).
3. Potential Chrome Web Store manual review delay due to the `webRequest` permission flag.

### 2.4 Recommendation

**Defer production activation of `chrome.webRequest`.** Keep Quick Profile on its current minimal permission set (`activeTab`, `downloads`, `scripting`, `sidePanel`, `storage`, optional HTTP(S) host permissions), and rely on DOM + Resource Timing + bounded user-initiated prefix/manifest resolution + independent frame sessions (`#163`). Revisit `optional_permissions: ["webRequest"]` only if real-world authorized media workflows demonstrate an unacceptable gap that cannot be solved via bounded prefix inspection.
