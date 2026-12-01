# Changelog

## [Unreleased]

- Refactor the SVG rendering pipeline (`lib/assets/svg/`) to separate isolated browser-native preview, selective document-dependent reconstruction, and independent export security (`DOMPurify` + `css-tree` + visual fidelity check / PNG fallback), unify Popup and DevTools DOM/response handling, support unknown HAR sizes and ambiguous SVG MIMEs/BOM, and add real XML DOM & Chromium verification.
- Resolve inline SVG sprites and same-document references, preserve original source, and render crisp vector thumbnails in Popup and DevTools.

- Initialize WXT Manifest V3 Chrome DevTools scaffold, localized in English, Korean and Japanese.
- Add open-source documentation and CI/security checks.
- Document the frontend inspector roadmap and split the panel into a dedicated UI shell and tested asset classification foundation. No resource capture yet.
- Add initial network Asset Explorer, with user-started inspection, search/filter, local preview and individual download of supported images, GIF and restricted static SVG.
- Apply FrilLab neutral design tokens and shadcn/ui primitives.
- Add bounded top-document DOM image and CSS background discovery, validated inline SVG source view and manual DOM rescan without additional permissions.
- Fix CI-reported Biome formatting and DevTools evaluation callback types.
- Add initial Data/Blob image support, bounded multi-select ZIP export, GLB/glTF metadata and texture references, and selected-element CSS inspector.
- Add synthetic loopback browser fixture and manual acceptance checklist.
- Add a localized toolbar usage-guide popup and verify both popup and DevTools entrypoints in the built manifest.
- Stabilize Phase 0 defects (enable 3D model download, prevent BatchDownload focus-loss remount, serialize Blob reads, add DOM scan timeout guard).
- Upgrade toolbar Popup to functional Quick Mode (`activeTab` + `scripting`) with search, filters, previews, SVG copy, and batch ZIP export.
- Extend 3D/Texture Inspector with glTF buffer/accessor/extension metadata and KTX2/HDR header inspection.
- Enhance Element Inspector with bounding coordinates, box summary, CSS custom properties, inherited styles, HTML/CSS reconstruction, and copy/save controls.
- Add Motion Inspector, Shader Inspector, and GPU Inspector DevTools views, extend synthetic loopback fixtures, and record real Chrome browser verification.

No release has been published.

- Improve Quick Mode with a visual thumbnail grid, extensionless image candidates, verified type/size updates, and opt-in ordinary-CORS external preview reads.
