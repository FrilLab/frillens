# Visual asset release — service and permission review

Status: source review on the PR #171 branch, pending exact-candidate CI and native browser verification.

## Service boundaries

- Recognize retired media formats and known URL suffixes only to reject them.
- Reject retired formats and stale media status in read admission and automatic validation.
- Reject media from native preview/download and original-tab actions, including mismatched image metadata.
- Reject legacy handoff operations and media-specific export configuration at the background message boundary.
- Keep visual formats, existing document proof, source observation, cancellation and native download consent intact.
- URL suffix evidence does not establish actual response content. Unverified original downloads remain explicitly unverified; validation and signature checks are still required for verified exports.

## Manifest and permission review

Source configuration and manifest verification agree on required permissions: activeTab, downloads, scripting, sidePanel, storage. No required host permissions, declarative content scripts, DevTools registration or externally_connectable are expected. The packaged manifest must still pass verification.

Optional host patterns are http://*/* and https://*/*. Selected observed external source access uses an origin-specific grant. When Chrome hides the active tab URL, explicit Side Panel ON can request both all-sites patterns. This broader grant is a known release decision, not an origin-specific grant. Existing document-scoped authorization is separate from Chrome's persistent permission. Do not change the activation UX without validating toolbar/Side Panel behavior.

## Before release

- Verify actual packaged manifest and absence of retired executable code.
- Verify all three localized manifest descriptions and matching README/store listings. The release-candidate privacy disclosure must retain the actual optional host grant, browser-native requests and external search disclosures.
- Exercise activeTab reuse, denied/revoked grants, stale tab/document/window and cross-origin navigation.
- Decide whether to replace first Side Panel all-sites grant with explicit toolbar activation. Keep disclosure accurate until a change is implemented.
- Verify original-download and export boundaries with real responses, including extensionless resources and misleading MIME.
- Re-run the full visual Browser QA suite, manual Chrome save/cancel checks and store privacy review.

Source inspection is not proof of security or browser compatibility; no release or merge approval is implied.
