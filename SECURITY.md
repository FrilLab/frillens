# Security policy

FrilLens is a public visual asset inspector. Report issues against the latest main commit.

Use [private vulnerability reporting](https://github.com/FrilLab/frillens/security/advisories/new) when enabled. Otherwise, request a private contact route in a public issue. Share the affected revision, browser version, impact and a bounded synthetic reproduction privately. Keep credentials, signed URLs and private page data out of reports.

## Inspection and permissions

The toolbar Popup and Side Panel share tab-scoped detection. An explicit ON action starts bounded inspection of observed visual assets on the active document. Toolbar activation provides temporary `activeTab` access; if Chrome hides the tab URL, activate the toolbar action first. Cross-origin assets served without CORS read headers may fail ordinary credentialless acquisition even when visible on the page. Eligible failed observations are grouped by exact HTTP(S) scheme and hostname (`http://host/*` or `https://host/*`) and surfaced in a compact awaiting-access host permission control (visible even when Safe mode is enabled) as well as the contextual asset detail fallback. Requesting a new optional host permission always requires an explicit user gesture; Chrome can retain that optional grant until the user revokes it (from FrilLens's overflow menu Manage host access control or Chrome's extension settings).

Existing exact-origin optional grants are reused automatically only while FrilLens detection is ON for the current authorized document; turning detection OFF halts acquisition regardless of retained browser host permissions. After approval, eligible observed assets for that exact host are automatically reverified through the existing bounded verification queue without rescanning or reloading the webpage, while skipping known restricted, invalid, redirected, or already-verified assets. Host permissions authorize browser-level cross-origin reads with credentials and referrers omitted and redirects rejected; they do not bypass server access controls (such as HTTP 401/403/404, login walls, or anti-hotlink checks) and never establish payload safety—every acquired payload still undergoes byte-level validation. Missing permissions, revoked permissions, or unavailable sources are never classified as unsafe payloads. Revoking an optional host permission cancels dependent in-flight operations and reconciles acquisition availability without marking previously validated bytes as malicious.

The collector reads bounded DOM, CSS and eligible Resource Timing information in the inspected document and accessible same-origin frames, including open shadow roots. It does not fetch bodies or capture credentials. Background control accepts messages from the extension's exact Popup and Side Panel URLs. Operation scope and one-time handoffs bind work to the authorized tab, window, document, origin and observation generation. Session storage holds bounded coordination records, preferences and digests.

Ordinary programmatic reads omit credentials and referrers, reject redirects, and require an eligible observed source. Navigation, permission loss, OFF, tab changes and view closure invalidate dependent work. Browser-managed downloads can continue after acceptance. If permission revocation prevents observer teardown by injection, the document-local observer stops on pagehide or expiry without forwarding data after authorization ends.

## Validation and export

- SVG source is treated as untrusted XML and CSS. Parsers bound depth, element count, references, dimensions and filter complexity. Reconstructed and edited outputs pass the SVG policy. SVG previews use isolated Blob images.
- Raster validation checks format and decoded-resource bounds. Automatic grid playback is limited to eligible verified GIF and supported SVG, subject to visibility, motion preferences and resource budgets. Other grid previews are static.
- Local font previews use generated font names in script-disabled isolated documents. Model loaders accept bounded observed dependencies and render locally acquired bytes with network access blocked. Draco and Basis decoders are packaged locally and hash-pinned. Model thumbnails are static.
- Complete validation, streamed container checks and structural/prefix inspection establish different levels of assurance. Rendering failures do not replace validation results. User-approved native originals require current observed-source evidence and may issue a new browser-managed request with cookies or redirects. Invalid, restricted or policy-blocked assets are ineligible. FrilLens never accepts Chrome dangerous-download warnings.
- ZIP32 exports use safe names, entry and byte budgets, and separate policy for structured glTF packages. File-backed writes commit after successful finalization. Temporary staging used by existing bounded large raster and GLB processing paths is cleaned up after processing, with reconciliation of abandoned files on a later run.
- Google Lens can receive an eligible query-free HTTPS source URL only after confirmation displays the exact URL. Other sources use manual Google Images search without extension-supplied bytes or URLs. See [Privacy](PRIVACY.md).

## Public package security

The public build ships the background service worker, Popup and Side Panel. The package verifier checks manifest permissions and CSP, listed browser entrypoints, executable inventory, local WASM and decoder hashes, and ZIP file hashes. Treat these checks as evidence about the generated package only; the repository also retains historical implementation and tests pending separately reviewed migration work. Runtime verification tests abort, discard and export boundaries with synthetic fixtures.

See [release preparation](docs/RELEASE.md) and the [release security audit](docs/RELEASE_SECURITY_AUDIT.md).
