# FrilLens release readiness

## v1.1.1 candidate: 3D discovery and viewing

Local working-tree evidence from 2026-12-27 on an Apple M2 with Playwright Chromium 160. It does not replace CI and Browser QA on the exact candidate commit, which the release PR records.

| Synthetic measurement | v1.1.0 code | Updated |
| --- | --- | --- |
| 24 sequential model thumbnails, hardware GPU | 1,181 ms | 376 ms |
| 24 sequential model thumbnails, software rendering | 3,513 ms | 1,020 ms |
| Open the 3D view to its first image, hardware GPU | 22–63 ms | 65–80 ms |
| Open the 3D view to its first image, software rendering | 116–240 ms | 785–910 ms |

- The first image of a 3D view is slower because each view generates its own lighting environment. The cost is small on a hardware GPU and a one-time pause of about 0.6 s without GPU acceleration. The material preview already had this cost.
- Opening a synthetic GLB right after the page loads it, at 20 MB/s: a 45.6 MiB model with eight 2K textures took 3.5 s with its materials (7.6 s as plain geometry before) and 1.2 transfers instead of 3. An 18.8 MiB model took 1.8 s; the previous build refused it. A 213.9 MiB, 8-million-triangle scan opens as a continuous simplified surface; the previous build could not show it. These are single runs with generated files.
- 709 unit tests, lint, type checking, architecture and package verification, the full Chromium E2E suite and `pnpm test:processing --phase4` passed. In the E2E grid test, Popup created one thumbnail context and Side Panel two, with a peak of one and none retained.
- `pnpm verify:manifest` now finds the Three.js chunk by module provenance instead of its generated file name, and requires exactly one copy.
- Still required: exact-candidate CI and Browser QA, and native desktop acceptance with real-world models.

## Published v1.1.0

The v1.1.0 Color Palette release builds on the published v1.0.1 release and [#227](https://github.com/FrilLab/frillens/pull/227) (issue [#226](https://github.com/FrilLab/frillens/issues/226)). Existing workstreams [#5](https://github.com/FrilLab/frillens/issues/5) and [#199](https://github.com/FrilLab/frillens/issues/199), [#200](https://github.com/FrilLab/frillens/issues/200), [#201](https://github.com/FrilLab/frillens/issues/201), [#202](https://github.com/FrilLab/frillens/issues/202), [#203](https://github.com/FrilLab/frillens/issues/203), [#204](https://github.com/FrilLab/frillens/issues/204) remain tracked; record exact candidate checks, package checksum and workflow links in the release PR.

### v1.1.0 implementation evidence

- Merged color source: `e8679de3bad2088875815930543e67e3064ca62dc182822a5b8dd94b42b8ba6c`. Required [CI](https://github.com/FrilLab/frillens/actions/runs/50594281790), [CodeQL](https://github.com/FrilLab/frillens/actions/runs/50594570337), [dependency review](https://github.com/FrilLab/frillens/actions/runs/50594281721), [lockfile audit](https://github.com/FrilLab/frillens/actions/runs/50594570310) and [secret scan](https://github.com/FrilLab/frillens/actions/runs/50594570298) passed. The [manual Browser QA workflow](https://github.com/FrilLab/frillens/actions/runs/50592362507) passed on the PR head with the same source tree.
- PR #227 reports 682 unit tests, full processing and Chromium E2E passing locally, with 90–105 ms of sliced scan work for a synthetic 10,005-element page and 1–4 ms for updates to 50 elements. These are prior implementation measurements, not a release artifact or a cross-platform performance guarantee.
- Verify the newly versioned package on its exact commit. Native clipboard/save actions, wide-gamut display on suitable hardware, locale/theme review and owner checks remain to be recorded. The color feature does not cover cross-origin frames, closed shadow roots, image/canvas pixels or complete stylesheet inspection.

## Historical v1.0.1 evidence

| Issue | Implementation and acceptance evidence |
| --- | --- |
| [#201](https://github.com/FrilLab/frillens/issues/201) | Native preview and original download preserve payload safety limits. See the [security findings and residual risks](RELEASE_SECURITY_AUDIT.md) and [negative tests](../tests/native-download-policy.test.ts). |
| [#202](https://github.com/FrilLab/frillens/issues/202) | Cancelled obsolete advanced thumbnail revisions without freeing the decoder lane prematurely or caching a stale result. The [queue regression](../tests/thumbnail-queue.test.ts) and [processing and lifecycle tests](../tests/processing-lifecycle-regression.test.ts) cover cancellation. |
| [#199](https://github.com/FrilLab/frillens/issues/199) | Fixed CSS image-set option discovery. See the [competitor comparison](RELEASE_COMPETITIVE_AUDIT.md) and [fixture](../tests/dom-assets.test.ts). |
| [#200](https://github.com/FrilLab/frillens/issues/200) | Corrected JPEG conversion completeness checks for inputs beyond the header sample. [Unit tests](../tests/raster-export.test.ts) also reject truncated input; [Chromium QA](../scripts/verify-chromium-e2e.mjs) converts a >256 KiB EXIF-rotated JPEG to an 8 × 12 PNG in both views and checks the output bytes. |
| [#203](https://github.com/FrilLab/frillens/issues/203) | Reconciled scope and access disclosures and included [third-party notices](../public/third-party-notices.txt) in the actual ZIP. [Package verification](../scripts/verify-manifest.mjs) checks shipped npm versions against the notices. See the [policy review](RELEASE_SECURITY_AUDIT.md). |

## v1.0.1 confirmed regressions

| Area | Finding and evidence |
| --- | --- |
| SVG discovery and dependencies | Repeated cumulative observer snapshots counted the same page SVG IDs as duplicate definitions. The observer now emits a deduplicated source snapshot plus explicit ambiguous IDs; genuine collisions remain unresolved. [Regression coverage](../tests/external-svg-sprite.test.ts) and [resolver coverage](../tests/svg-resolver.test.ts) exercise repeated ChatGPT-style sprite references, dynamic changes, mixed same-document dependencies and reconstruction. |
| Verification retry admission | Host-access and external-sprite callers reset failed assets before knowing whether the bounded scheduler accepted retry IDs, which could strand assets in a pending state. They now reset only admitted IDs. [Host access regression](../tests/host-access.test.ts), [scheduler concurrency regression](../tests/processing-performance.test.ts) and sprite controller coverage exercise rejected and duplicate admission. |

## Browser evidence and limits

The [existing #5 coverage](https://github.com/FrilLab/frillens/issues/5) informed the current asset-only harness. The candidate gate runs the production ZIP verifier, packaged Chromium E2E with synthetic fixtures, and the processing benchmark and large-file suite. The browser report distinguishes Chromium-controlled native Popup and docked Side Panel from shared-view tests driven through extension pages.

The harness checks native activation, same-document and cross-origin lifecycle behavior, supported raster and SVG decode, image animation tracks, static model and texture views, asset and sequence actions, export bytes, and cancellation. Unit and Rust tests provide additional format, admission and abuse-boundary coverage. [Format QA](FORMAT_QA.md) remains a target matrix. Exhaustive coverage of all formats, website patterns and platform-specific picker behavior must be supported by specific evidence.

Benchmark timings are single runs on the recorded browser and host. Main-page heap snapshots exclude workers and GPU memory. Timing comparisons are descriptive. The staged-file count tests verify cleanup for the exercised paths; abrupt OS termination and manual system file-picker behavior require separate checks.

## Release decision

NO-GO until mandatory checks pass on the exact v1.1.1 candidate and native permission, clipboard, and save-dialog acceptance are recorded. The maintainer-approved OPFS policy reconciliation now explicitly permits only the existing bounded raster/GLB staging paths; it does not change runtime storage limits. The follow-up native download correction distinguishes session read exhaustion from payload inspection limits, keeps native preview disabled for session exhaustion, and preserves unverified-only consent and known denials. Re-run the full gate after these changes. The owner also needs to verify the dashboard disclosures, confirmed publisher and privacy URL, listing screenshots in both themes and all locales, and the checksum of the selected upload. The [submission worksheet](STORE_SUBMISSION.md) records owner actions.
