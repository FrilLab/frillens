# FrilLens roadmap

## Advanced asset thumbnails and sequences

[#105](https://github.com/FrilLab/frillens/issues/105), [#106](https://github.com/FrilLab/frillens/issues/106) and [#107](https://github.com/FrilLab/frillens/issues/107) target the public Popup and Side Panel. The explicit Full Profile remains a compatibility target. New DevTools UI integration is deferred under the revised milestone scope. Compressed KTX2, external model dependency acquisition, and reconstruction or transcoding of sequences are outside this milestone.


Tracking issue: [#2 — Frontend Rendering Inspector](https://github.com/FrilLab/frillens/issues/2).

Single purpose: inspect and debug frontend rendering resources. This roadmap describes planned capabilities, not current functionality or a commitment to store approval.

## Release direction

The first public Chrome package is the Quick Profile, focused on the Popup and Side Panel Asset Explorer. The Full Profile preserves all existing DevTools source and coverage in this repository. DevTools feature development is deferred, and the corresponding roadmap issues stay open. HAR-only discovery, recorded response reads and recorded glTF dependency acquisition require Full. Both profiles use the same processing engines and permissions.

Keep Blob model discovery [#104](https://github.com/FrilLab/frillens/issues/104), static model thumbnails [#105](https://github.com/FrilLab/frillens/issues/105), texture thumbnails [#106](https://github.com/FrilLab/frillens/issues/106), image sequences [#107](https://github.com/FrilLab/frillens/issues/107) and Rust extraction [#83](https://github.com/FrilLab/frillens/issues/83) independently reviewable.

## Development history and milestones

- **0.1 — Asset Explorer (P0):** user-initiated inspection in the current DevTools tab; discover images (PNG/JPEG/WebP/AVIF/GIF), SVG and CSS background assets; classify, deduplicate, filter, preview, show available metadata and export authorized assets on request. Add 3D files, textures and font metadata as follow-up work.
- **0.2 — Element Inspector:** select a page element, inspect DOM/SVG, computed CSS and accessible rules, variables, pseudo-elements, layout and inherited styles. Export a clearly labeled reconstruction rather than claiming original component source.
- **0.3 — Motion Inspector:** CSS animations/transitions, duplicate/comma `@keyframes`, Web Animations API timing (`playbackRate`, scroll/view `timelineType`), easing curves, and observable animation matrix:
  - Supported (read-only): declarative CSS `@keyframes` & transitions, Web Animations API (`Element.getAnimations()`), inline/resolved SVG animations.
  - Intentionally unsupported without separate security review: arbitrary third-party runtime animation engines (GSAP timelines, custom `requestAnimationFrame` loops, Three.js `AnimationMixer`, Lottie internals), because automatic monkey-patching or private object traversal violates page non-mutation and strict isolation boundaries.
- **0.4 — Shader Inspector:** GLSL/WGSL source and stage, uniform/binding metadata. Any execution preview requires a separate sandbox and security review.
- **0.5 — GPU Inspector:** Canvas, WebGL/WebGL2 and WebGPU resource/command diagnostics, draw calls and performance; bounded, explicitly initiated frame recording/replay on authorized test pages.
- **Public release preparation:** stabilize Quick, verify accessibility and en/ko/ja localization, review security and policy, and require exact-commit browser evidence and owner approval before submission.

## First implementation slice

Asset Explorer is the first vertical slice. Use DevTools APIs where possible; preserve the existing no-privileged-permissions manifest until a specific reviewed feature requires a change. Initial implementation covers HTTP(S) image response metadata, explicit selected preview and individual download for PNG/JPEG/WebP/AVIF/GIF and conservative static SVG. The next slice adds bounded top-document image and CSS background discovery and static inline SVG source view. Remaining 0.1 work includes browser smoke tests, broader DOM coverage, 3D/texture/font follow-up, and safe preview/export refinements. Do not mark the milestone complete until verified.

## Release gates

Each milestone requires focused tests with synthetic fixtures, privacy and permission review, correct user-facing claims, and passing CI. Capture must be explicitly initiated, scoped to the inspected tab, bounded and cleared on navigation/stop. No credential collection, unrelated browsing logs, access-control or DRM bypass, remote telemetry, or unauthorized redistribution. Never execute captured source in extension contexts.

## Agent-ready execution issues

- [#5 Real Chrome verification and fixture](https://github.com/FrilLab/frillens/issues/5)
- [#6 Data/Blob URL images](https://github.com/FrilLab/frillens/issues/6)
- [#7 Multi-selection and ZIP](https://github.com/FrilLab/frillens/issues/7)
- [#8 GLB/glTF and texture references](https://github.com/FrilLab/frillens/issues/8)
- [#9 Element Inspector](https://github.com/FrilLab/frillens/issues/9)

Initial implementations are under review; individual issue acceptance criteria and actual browser evidence remain required.


## Processing and rendering follow-up

Phase 3 adds supported Quick Mode model, texture, and font inspection, stable same-origin GLB range reads, direct validated media entries in file-backed ZIPs, and bounded local Meshopt rendering. Phase 4 unifies Quick Mode rendering and adds scoped operation handoff, range-free GLB prefix inspection, explicit website GLB rendering acquisition, and bounded unknown-length ZIP entries. Subsequent RC milestones add unified animated GIF/WebP/APNG/AVIF frame inspection, locally packaged Draco and Basis ETC1S/UASTC KTX2 previews, lightweight static raster Export, Sequence current-frame and selective ZIP export, and discovery limit indicators. Remaining post-release items include large recorded responses, incremental WebM/FLAC/OGG, authorized website glTF dependency resolution, broader GPU-compressed KTX2 formats, broader performance coverage, and native save-dialog acceptance. Shared Rust engine extraction is tracked separately in [#83](https://github.com/FrilLab/frillens/issues/83).
