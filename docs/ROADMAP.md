# FrilLens roadmap

Tracking issue: [#2 — Frontend Rendering Inspector](https://github.com/FrilLab/frillens/issues/2).

Single purpose: inspect and debug frontend rendering resources. This roadmap describes planned capabilities, not current functionality or a commitment to store approval.

## Milestones

- **0.1 — Asset Explorer (P0):** user-initiated inspection in the current DevTools tab; discover images (PNG/JPEG/WebP/AVIF/GIF), SVG and CSS background assets; classify, deduplicate, filter, preview, show available metadata and export authorized assets on request. Add 3D files, textures and font metadata as follow-up work.
- **0.2 — Element Inspector:** select a page element, inspect DOM/SVG, computed CSS and accessible rules, variables, pseudo-elements, layout and inherited styles. Export a clearly labeled reconstruction rather than claiming original component source.
- **0.3 — Motion Inspector:** CSS animations/transitions, keyframes, Web Animations API, easing and observable JS animation timing.
- **0.4 — Shader Inspector:** GLSL/WGSL source and stage, uniform/binding metadata. Any execution preview requires a separate sandbox and security review.
- **0.5 — GPU Inspector:** Canvas, WebGL/WebGL2 and WebGPU resource/command diagnostics, draw calls and performance; bounded, explicitly initiated frame recording/replay on authorized test pages.
- **1.0 — Release:** stability, accessibility, en/ko/ja localization, optional FrilCraft integration, security and policy review, package verification and human-approved store submission.

## First implementation slice

Asset Explorer is the first vertical slice. Use DevTools APIs where possible; preserve the existing no-privileged-permissions manifest until a specific reviewed feature requires a change. Start with metadata for rendering resources, not arbitrary request/response logging. Add preview and export only after resource access and rendering safety are verified.

## Release gates

Each milestone requires focused tests with synthetic fixtures, privacy and permission review, correct user-facing claims, and passing CI. Capture must be explicitly initiated, scoped to the inspected tab, bounded and cleared on navigation/stop. No credential collection, unrelated browsing logs, access-control or DRM bypass, remote telemetry, or unauthorized redistribution. Never execute captured source in extension contexts.
