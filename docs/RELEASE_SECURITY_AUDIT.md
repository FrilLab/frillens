# Visual asset release security review

Scope reviewed 2026-12-11 under [#201](https://github.com/FrilLab/frillens/issues/201) and [#203](https://github.com/FrilLab/frillens/issues/203). Exact-candidate results are tracked in [#204](https://github.com/FrilLab/frillens/issues/204) and [draft PR #205](https://github.com/FrilLab/frillens/pull/205).

## Findings and verification

| Severity | Finding and affected path | Mitigation and evidence |
| --- | --- | --- |
| Medium | A payload inspection limit could leave native preview or original download eligible. | [Native policy](../lib/assets/native-download.ts) now honors XML, decoder and security inspection limits. Acquisition byte limits still select the existing explicitly unverified route. [Tests](../tests/native-download-policy.test.ts) verify no Chrome download is requested for a blocked diagnostic. |
| Low | Obsolete thumbnail revisions could continue rendering and publish a cache entry. | [Thumbnail ownership](../lib/assets/thumbnail-queue.ts) now cancels queued and active obsolete revisions and waits for active decoder settlement. [Tests](../tests/thumbnail-queue.test.ts) exercise a late result and retained lane. |
| Release disclosure | The security policy described retired execution paths and incorrect permission and retention behavior. | Synchronized the public [security policy](../SECURITY.md), [privacy policy](../PRIVACY.md), [store worksheet](STORE_SUBMISSION.md) and localized [listing drafts](RELEASE.md) with shipped scope and actual access. |
| Supply chain | The ZIP included decoder notices only, while bundled JavaScript, CSS and WASM use other third-party code. | Packaged [additional notices](../public/third-party-notices.txt) from the bundle inventory and locked WASM Cargo graph. ZIP verification requires them and compares the emitted npm versions against notice labels. Decoder license and hash checks remain in place. |

## Reviewed boundaries

- [DOM metadata admission](../lib/assets/dom-snapshot.ts), [read admission](../lib/assets/resource-reader.ts), and [observed acquisition](../lib/assets/popup.ts) bind candidates to bounded discovery and actual document evidence. Tests cover stale scope, credentials, redirects, and resource limits. Native URL downloads can receive different bytes from an earlier validation. Their consent and trust labels disclose that distinction.
- [Background messages](../entrypoints/background.ts), [tab controls](../lib/runtime/tab-controls.ts), [handoffs](../lib/runtime/quick-handoff.ts) and [operation coordination](../lib/runtime/operation-coordinator.ts) enforce sender, active context and document ownership checks. Permission revocation can prevent an observer teardown injection. The isolated observer then expires within its existing window or stops on pagehide.
- [SVG](../lib/assets/svg/security.ts), [binary source](../lib/assets/binary-source.ts), [model dependency](../lib/assets/gltf-dependencies.ts), and [font preview](../components/assets/font-preview.tsx) apply bounded validations and isolated rendering. [ZIP](../lib/assets/zip.ts) and [export](../lib/assets/export.ts) enforce separate structured and flat archive policies. Synthetic negatives and Rust property tests cover malformed data within fixed budgets.
- Lens shares an eligible HTTPS URL only after confirmation. Hostname checks are heuristic and query exclusion does not establish that the path is public. [Privacy](../PRIVACY.md) discloses that residual risk.
- The actual package verifies MV3, the five declared API permissions, optional HTTP(S) patterns, three language catalogs, CSP, bundled code provenance, WASM and decoder hashes, and absence of dedicated retired executables. Protection relies on these checks and application-level boundaries together.

## Store policy and release gates

Reviewed the Chrome Web Store program policies, Limited Use and disclosure rules, permission guidance, and remote hosted code requirements on 2026-12-11. The disclosed single purpose is active-tab visual asset inspection and export. The runtime requests optional access for one observed external scheme and host, while Chrome's manifest declares eligible patterns. The package bundles executable code locally. Local processing still handles website content and URLs, and the listing discloses the optional confirmed URL transfer. [Program policies](https://developer.chrome.com/docs/webstore/program-policies/) · [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use) · [Disclosure requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements) · [Declare permissions](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions) · [Remote hosted code](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code)

Existing large raster and GLB paths use operation-scoped OPFS. This behavior is documented in the privacy disclosure and exercised by processing QA. The checked-in temporary-storage rule in [AGENTS.md](../AGENTS.md) still specifies a legacy media-only exception. Maintainers must reconcile that policy with the already-shipped processing paths before approving release.

Require exact-candidate verification, desktop permission and save-dialog acceptance, review of dependency and toolchain notices, and dashboard declarations. Automated scanning gives bounded evidence about the checked revision. The dashboard and submission remain owner-controlled.
