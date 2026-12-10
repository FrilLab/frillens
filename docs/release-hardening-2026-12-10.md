# Release hardening — 2026-12-10

## Changes

- Remove broad runtime host requests; hidden tab URL requires toolbar invocation. Specific external source host approval remains available. Existing broad grants from development builds are not silently revoked; users can remove them in Chrome settings.
- Show exact URL at Lens consent; query-bearing, HTTP, nondefault-port and local/IP URLs use manual search. Host heuristics are not a public-access proof.
- Reuse the original-download denial policy for original-tab navigation and fallback, including fresh acquisition-denial diagnostics; require asset evidence at the native browser API wrapper.
- Keep structurally inspected models unverified in batch review; they remain exportable with explicit Download all consent, not Verified only. Reject fresh acquisition-denial diagnostics in both individual and batch fallback.
- Synchronize privacy and store disclosures with progressive discovery, independent verification scheduling, disk-backed raster/GLB previews and session retention.
- Keep existing asset categories, validation limits, consent, packaging and permissions declaration; no new dependency or permission.
- Native Browser QA previously failed locating a renamed font using the exact visible filename/title. Select fixture cards using a stable source filename attribute, without changing displayed font names or thumbnail assertions. Re-run to establish actual browser behavior.

## Release gates still required

- Exact candidate CI, CodeQL and lockfile/secret/dependency checks. Same-repository release branches (`fix/release-*`, `release/*`) now opt into pre-merge full Browser QA and CodeQL; the PR browser run is test evidence, not a store submission artifact. Re-run exact main candidate verification after merge.
- Full Browser QA plus native toolbar/Side Panel activation, optional permission denial/revocation, real Chrome save dialogs, unsafe originals, large asset grids, cancellation, simultaneous OPFS staging and interrupted cleanup.
- Confirm all store disclosure categories, actual screenshots, privacy URL, publisher identity, dependency license obligations and final artifact checksum. No auto-publish.

Official policy references: https://developer.chrome.com/docs/webstore/program-policies/permissions and https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements .
