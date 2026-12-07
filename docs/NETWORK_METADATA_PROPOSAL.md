# Network Metadata Discovery — Capability Evaluation & Optional `chrome.webRequest` Proposal

> **Status:** Architecture evaluation & review gate. **Not activated in production.** No manifest permissions (`webRequest`, broad host permissions) or runtime network observers have been added.

## 1. Measured Browser Behavior vs. Architectural Assumptions

Before considering any privileged network API, FrilLens evaluates what is observable in Quick Profile using only `activeTab`, `scripting`, and optional per-origin HTTP(S) host permissions.

### 1.1 Measured Behavior (Verified in Packaged Chromium & Synthetic Media Test Lab)

- **DOM (`<video>`, `<audio>`, `<source>`, `srcObject`):** Reliably observes element presence, `currentSrc`, `<source type>`, `duration`, `videoWidth`/`videoHeight`, `poster`, `mediaKeys`, `encrypted` events, and `srcObject instanceof MediaStream`. MSE players binding `blob:` URLs hide the underlying manifest URL from DOM attributes.
- **Resource Timing (`PerformanceResourceTiming`):**
  - On same-origin and CORS/TAO-permitted requests, Chromium exposes `name`, `initiatorType`, `responseStatus`, `decodedBodySize`, and `contentType`.
  - **Measured MIME minimization:** Chromium minimizes `application/dash+xml` to `application/xml` in `PerformanceResourceTiming.contentType` (verified in `verify-video-chromium.mjs`).
  - **Measured cross-origin withholding:** Without `Timing-Allow-Origin`, cross-origin entries report `decodedBodySize === 0` and omit `contentType` / `responseStatus`.
  - **Measured header omission:** `Content-Disposition` and `Content-Range` are not exposed by Resource Timing.
- **Bounded Frame Diagnostics (`#162` / `#163`):**
  - Same-origin `<iframe>` documents are observable with browser-verified `frameId` and `documentId` via `chrome.scripting.executeScript({ target: { tabId, allFrames: true } })` under `activeTab`.
  - Unapproved cross-origin `<iframe>` documents are skipped and counted in `skippedCrossOriginFrames`; their subresources are not visible in top-document Resource Timing.
- **Cooperative Test-Player Diagnostics:** Only available when an owned test page explicitly exposes aggregate diagnostic counters; never available on arbitrary third-party websites.

### 1.2 Architectural Assumptions & Unmeasured Real-World Variance

- Real-world CDN header policies (`Timing-Allow-Origin`, `Access-Control-Allow-Origin`, opaque redirects, signed token rotation) vary widely across sites and are **not** quantified by a universal coverage percentage.
- The legitimate discovery gaps that remain without `webRequest` are:
  1. Cross-origin extensionless manifests served without `Timing-Allow-Origin` where Resource Timing omits `contentType` and the URL path lacks `.m3u8`/`.mpd` or explicit manifest tokens.
  2. Distinguishing HTTP `401`/`403` from `200` on cross-origin resources prior to explicit user-initiated inspection.
  3. Reading `Content-Disposition` filename hints for extensionless progressive media before bounded prefix inspection.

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

- **Manifest permission:** `"optional_permissions": ["webRequest"]` (preferred over required `"webRequest"` so users who do not opt in never grant it).
- **Host permissions:** `chrome.webRequest.onHeadersReceived` only fires for URLs matching granted host permissions. Without broad host permissions, it only sees origins the user has already explicitly granted via optional host permissions.
- **MV3 Service Worker lifecycle limitation:** MV3 Service Workers terminate when idle; ephemeral header metadata cannot persist across restarts without violating FrilLens's no-keep-alive and no-persistent-cache policies.
- **No WebRTC / MSE visibility:** `chrome.webRequest` does not observe WebRTC DataChannels, `RTCPeerConnection` media tracks, or `SourceBuffer` appends — consistent with FrilLens's policy against peer-traffic or decrypted-buffer capture.

### 2.3 Privacy & Chrome Web Store Disclosure Impact

Activating `webRequest` in production would require:
1. Explicit maintainer security review and sign-off.
2. Updating `PRIVACY.md` and Chrome Web Store permission justifications to explain active-tab metadata-only header observation during explicit Quick Mode ON.
3. Additional Chrome Web Store manual review scrutiny associated with `webRequest`.

### 2.4 Recommendation

**Defer production activation of `chrome.webRequest`.** Keep Quick Profile on its current minimal permission set (`activeTab`, `downloads`, `scripting`, `sidePanel`, `storage`, optional HTTP(S) host permissions), and rely on DOM + Resource Timing + bounded user-initiated prefix/manifest resolution + independent frame sessions (`#163`).
