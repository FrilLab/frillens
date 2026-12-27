# FrilLens roadmap

Tracking issue: [#2 — Frontend Rendering Inspector](https://github.com/FrilLab/frillens/issues/2).

## Product direction

FrilLens is the public visual web asset inspector. Focus on images, SVG, animated images, 3D models, textures/materials, fonts, image sequences and page colors in the toolbar Popup and Chrome Side Panel. The advanced Video/Audio and DevTools code has been preserved in the separate FrilLens Plus track by the maintainer. Plus development is deferred; pricing, licensing and distribution are not decided.

This is a scope decision, not a claim that the existing code has already been removed. [AGENTS.md](../AGENTS.md) governs the transition.

## P0 — Separate and stabilize

- Trace the legacy Video/DevTools dependency graph; remove their public UI, dedicated acquisition/processing code, Worker and bridge entrypoints, Full build targets and exclusive dependencies in a separate reviewed PR.
- Preserve common DOM/CSS/Shadow DOM/same-origin frame observation, Data/Blob acquisition, authorization, bounded validation, Rust/WASM, ZIP, lifecycle and Side Panel handoff.
- Verify image and SVG discovery, editing, previews and exports; retain safe SVG isolation.
- Verify GLB/glTF, HDR/KTX2, material previews and font thumbnails, including supported local compressed decoders and bounded observed same-origin dependencies.
- Verify animated-image playback, frame snapshots, sequence grouping, Current and selective ZIP. Fix actual browser regressions without weakening assertions.
- Ensure package inventories exclude legacy advanced executable modules after removal; keep existing checks until the removal PR replaces them with equivalent asset coverage.
- Permission audit finding: the Side Panel ON flow requests optional all-sites HTTP(S) access only if Chrome hides the active tab URL. The existing toolbar activeTab grant and observed external-origin permission path are narrower. Before release, verify denial/revocation and consider requiring toolbar activation rather than requesting all-sites access; do not silently broaden the manifest or inspect other tabs.
- Complete exact-candidate CI, Browser QA, native permission/save-dialog acceptance, en/ko/ja metadata, privacy review and store screenshots. Release only with maintainer approval.

## P1 — Strengthen the asset product

- Color palette (released in v1.1.0; [#227](https://github.com/FrilLab/frillens/pull/227), [#226](https://github.com/FrilLab/frillens/issues/226)): discover, organize and export colors applied on the current page as a read-only design resource. CSS editing, complete stylesheet export, eyedropper or image-based extraction, generated palettes, contrast analysis and broader design tokens are out of scope and need a separate decision. Element/CSS inspection remains in FrilLens Plus.

- 3D discovery and viewing (implemented for v1.1.1; release verification pending): consistent studio lighting, reused thumbnail renderer, visible-mesh framing, nested `<model-viewer>` discovery, triangle-count sorting, and single-transfer opening of large models with progress and materials. Broader payload validation stays in [#209](https://github.com/FrilLab/frillens/issues/209). Lighting presets, measurement, model editing and format conversion are out of scope.

- Responsive images: collect bounded declared `srcset`, `picture` and common lazy-image references without forcing page loads or inventing URLs. Keep declared width/density distinct from decoded dimensions; preserve explicit acquisition and verify native behavior before release.

- Asset browsing: compact filter/sort controls next to search, format and minimum image dimensions/file size, explicit unknown metadata filters, name/size/pixel-area ordering using existing metadata only. Preserve Safe, category, grouping and selection behavior; verify Popup and Side Panel before release.

After the first verified release, prioritize user-reported regressions, model and texture compatibility, thumbnail reliability, metadata clarity, discovery performance, SVG editing, animation and sequence UX. Avoid speculative refactors and unnecessary dependencies.

Relevant existing tracking: [#5 Chrome verification](https://github.com/FrilLab/frillens/issues/5), [#6 Data/Blob](https://github.com/FrilLab/frillens/issues/6), [#7 ZIP](https://github.com/FrilLab/frillens/issues/7), [#8 glTF dependencies](https://github.com/FrilLab/frillens/issues/8), [#30 model/texture follow-up](https://github.com/FrilLab/frillens/issues/30), [#83 Rust extraction](https://github.com/FrilLab/frillens/issues/83), [#104 Blob models](https://github.com/FrilLab/frillens/issues/104), [#105 model thumbnails](https://github.com/FrilLab/frillens/issues/105), [#106 texture thumbnails](https://github.com/FrilLab/frillens/issues/106), [#107 sequences](https://github.com/FrilLab/frillens/issues/107). Issue completion requires its own evidence; this document does not change issue state.

## Deferred — FrilLens Plus

Progressive video/audio, HLS/DASH, media intelligence, streaming muxing/recording, DevTools-recorded resources, Element/Motion/Shader/GPU inspectors and deeper web resource analysis belong to a separate future product track. Historical issues (including [#9](https://github.com/FrilLab/frillens/issues/9) and [#28](https://github.com/FrilLab/frillens/issues/28)) are not active implementation instructions for this repository. Do not expand or restart them here.

## Release gates

All work requires focused synthetic or licensed fixtures, minimal permissions, local bounded processing, current-document lifecycle cleanup, accurate capability claims and concrete test evidence. No remote executable code, credential collection, access-control/DRM bypass or unauthorized redistribution. Maintain required checks and never merge or publish automatically. See [release preparation](RELEASE.md) and [asset testing](ASSET_TESTING.md).
