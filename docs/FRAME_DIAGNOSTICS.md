# Embedded-frame diagnostic scope & session registry (issue #163)

`lib/runtime/frame-diagnostic-scope.ts` provides the bounded identity and cancellation primitive (`createFrameDiagnosticScope`), and `lib/runtime/frame-session-registry.ts` integrates it into the view-owned observation lifecycle (`createFrameSessionRegistry`, wired into `createPopupSession`).

## Design invariants

- **Independent identity:** Every tracked child frame (`frameId > 0`) carries `{ tabId, windowId, frameId, documentId, origin, generation }`. Untrusted page data is never accepted as proof of identity or authority.
- **Lifecycle & cancellation:** Bound to the active parent `QuickDocumentScope`. Parent navigation, tab switch, OFF, disposal, child frame navigation (new `documentId`/`origin`/`generation`), origin permission revocation, or 30-minute observation expiry immediately aborts tracked work and discards stale child diagnostics.
- **Shared tab-level budgets:** Enforces shared limits across all frames in a tab (`maxFrames: 8`, `maxDiagnostics: 64`, `maxMetadataBytes: 16 KiB`, `maxConcurrentTasks: 2`). Budgets are never multiplied by frame count.
- **Metadata-only & least-privilege:** Diagnostics store only opaque frame-local IDs and orthogonal awareness states — never raw URLs, signed query parameters, credentials, headers, or acquisition handles. No automatic permission prompts, no global injection into unapproved cross-origin frames, and no flattening of child media URLs into parent download authority.
- **Permission gate:** `hasExplicitOriginPermission(origin)` checks `chrome.permissions.contains` only and never invokes `chrome.permissions.request`. Any future expansion of production permissions requires separate maintainer security review and Chrome Web Store disclosure updates.
