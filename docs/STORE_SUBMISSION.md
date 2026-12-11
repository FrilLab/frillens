# Chrome Web Store — FrilLens v1.0.0 submission worksheet

Status: asset-only target candidate preparation, not submitted or approved. Video/Audio and DevTools-exclusive functionality have been removed from the public build; verify the exact release package before submission. Legacy classification remains for rejection. Review the actual manifest, locales, package inventory and updated privacy policy before certifying dashboard fields.

## Store listing

- Name: FrilLens – Image & Asset Downloader
- Category suggestion: Developer Tools (choose the matching available category in the dashboard).
- Short description: Discover, inspect, and download images, SVG, animated images, 3D models, textures, fonts, and sequences from the active webpage.
- Publisher: FrilLab (confirm dashboard identity).
- Website: https://frillab.com/ (confirm publisher ownership and product link).
- Support: https://github.com/FrilLab/frillens/issues
- Privacy policy: https://github.com/FrilLab/frillens/blob/main/PRIVACY.md (verify public accessibility after merge).
- Default language: English. Korean and Japanese localized listing drafts: [RELEASE.md](RELEASE.md).
- Distribution proposal: free, public, all supported regions, subject to owner approval. Do not publish automatically.

### English long description

Discover. Inspect. Export.

FrilLens helps you find and save assets used by the active webpage. Turn detection on in the toolbar Popup or Side Panel, browse the assets you need, preview them, and export permitted files.

- Images and SVG: preview, inspect dimensions and format, edit supported SVG, and export static images as PNG, JPEG or WebP.
- 3D assets and textures: inspect compatible GLB/glTF models, HDR and KTX2 textures, and browse material groups with static previews or texture fallbacks.
- Animated images and sequences: browse supported animation frames and image sequences, save selected frames, and export originals in ZIP archives.
- Fonts: group discovered font families and preview and save supported font files.

Processing stays on your device. FrilLens has no account or analytics server. It inspects the active tab only when you enable detection. Optional host access is requested through Chrome; user-initiated external image search can share an eligible HTTPS image URL with Google Lens after you confirm the displayed URL. FrilLens uses the active page URL, observed resource URLs and limited page content to discover, identify and group assets.

Only save assets you own or have permission to download. Video and audio, protected media, and unsupported visual formats are outside the public product scope. Availability depends on the site's access rules, browser compatibility and local processing budgets.

## Privacy practices — dashboard text

Single purpose: Discover, inspect, preview and export user-authorized assets from the active webpage, after the user enables inspection.

- activeTab: Temporarily access the selected tab after the user invokes the toolbar action so the extension can inspect assets.
- scripting: Run bundled resource discovery and bounded local acquisition code in the explicitly enabled active tab.
- downloads: Initiate and monitor only user-requested file exports and downloads.
- sidePanel: Display the same asset explorer in a persistent side panel and continue user-selected tasks.
- storage: Keep scoped detection intent, preferences, bounded operation metadata and handoff information in Chrome session storage.
- optional http://*/* and https://*/* host patterns: Request only the observed external resource's individual scheme/host when the user explicitly approves a blocked source read. No all-sites permission request. If Chrome hides the current tab URL, invoke the toolbar action to obtain activeTab access before enabling detection. Existing grants are reused.
- Remote code: No. Scripts, WASM modules and decoder logic are bundled locally. Remote asset bytes are input data, not executable extension logic.

Data disclosures: review the actual dashboard categories. Website content and active-page/resource URLs (web history category if applicable) are handled locally for the stated purpose; no backend collection of browsing history, analytics or credentials. Do not equate local processing with no data access. Browser-managed requests can include cookies/redirects in the separately disclosed native paths; explicit Google Lens search can share a confirmed query-free HTTPS URL shown in the confirmation. Other URLs use manual search without transfer. Use [PRIVACY.md](../PRIVACY.md) as the full disclosure; confirm all certification statements manually.

## Required visual assets

Use the actual unmodified Quick candidate, synthetic fixtures and no private data. Capture 1280 × 800 PNG/JPEG screenshots (one required, five recommended). The small promo tile is 440 × 280; optional marquee is 1400 × 560. Use the existing 128 × 128 icon at public/icon/icon-128.png after visual review. No fabricated product UI.

1. Discover: native toolbar Popup, populated image and SVG grid.
2. Inspect & Export: Side Panel with image metadata, SVG editing or static export.
3. Animated Images: supported frame inspection and PNG snapshot.
4. 3D & Materials: local fixture model and actual material thumbnails.
5. Sequences: frame navigation and selected ZIP workflow.

Brand guidance: #1186CE and #FFCD49, consistent title and minimal copy. Check actual en/ko/ja strings and both themes. Use owned or synthetic content only. Screenshots and promotional artwork remain manual deliverables.

## Candidate ZIP and acceptance

Run required CI and Browser QA on the exact candidate SHA. After exact-commit CI and Browser QA verification, the release workflow is expected to upload `frillens-quick-store-candidate`, containing `frillens-1.0.0-chrome.zip`, package inventory, commit.txt and SHA256SUMS. Extract the artifact wrapper and upload only the inner Quick ZIP. Verify checksum and commit; do not upload historical Full packages or test fixtures. No automatic store submission or release publication.

Native gate: use desktop Chrome to load the built Quick directory, confirm toolbar/Side Panel access and permission denial/revocation, native picker cancel and commit, image/SVG/3D originals, compact filters, material previews, ON/OFF/navigation cleanup, keyboard navigation, light/dark and three locales. Record browser/OS, SHA, results and screenshot paths in issue #5.

Owner gate: review public metadata and privacy URL, check developer account/contact and 2-step verification, verify distribution choices, and explicitly approve the GitHub Release and store submission. Review may still reject the extension; no approval guarantee.

Official references: [Listing requirements](https://developer.chrome.com/docs/webstore/program-policies/listing-requirements), [Listing images](https://developer.chrome.com/docs/webstore/images), [Privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [Program policies](https://developer.chrome.com/docs/webstore/program-policies/policies), [Prohibited products](https://developer.chrome.com/docs/webstore/program-policies/malicious-and-prohibited/).
