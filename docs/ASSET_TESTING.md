# Real Chrome smoke test (#5)

## Reproducible fixture

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm verify:manifest
pnpm fixture
```

Load `.output/chrome-mv3` as an unpacked extension in Chrome Developer mode. Open DevTools before navigating to `http://127.0.0.1:4178`. Select **FrilLens**. All fixture assets are synthetic; the fixture server binds to loopback only.

## Acceptance checks (manual desktop Chrome required for HTTP fixture)

- Toolbar Quick Mode: pin FrilLens, click its icon on `http://127.0.0.1:4178`, click **ON**, and verify DOM images, CSS backgrounds, inline SVG, Data URLs, and same-origin Blob URLs load without calling DevTools APIs. Verify cross-origin resources (if any) stay metadata-only until explicit ON action and non-HTTP pages show the unsupported message.
- DevTools Registration: close/reopen DevTools after installation, select FrilLens in the toolbar or overflow menu, and confirm `panel.html` loads without console errors across all five views.
- Asset Explorer: Start, list, search, and filter PNG/JPEG/WebP/AVIF/GIF, external and inline SVG; check duplicate URL and query-redacted names. Preview and download, compare bytes against fixture. Check GIF animation and actual dimensions. Unsupported SVG must not export.
- DOM/CSS: `srcset`/`currentSrc`, `video poster`, multiple backgrounds and `::before`/`::after`. Click **Add dynamic images** and **Scan DOM**. Preserve log and navigate: inspection must stop and clear.
- Data and Blob: base64 GIF, percent-encoded SVG, existing same-document Blob GIF; read only selected Blob, revoke it and confirm failure. No HTTP replay. Check unknown MIME, oversize, and active SVG rejection.
- Batch ZIP: select three supported assets, **Download** once. Verify filenames are flat/unique and bytes preserved, failures reported. Cancel, change selection, switch views, or stop mid-preparation. Verify the master checkbox selects visible readable assets (up to 20), unchecking clears all, partial selection is indeterminate, and changing category or search clears selection and preview, including pending SVG reads. Verify a single click starts ZIP download without a second confirmation in the extension.
- 3D Models & Textures: click **Load model, texture & shader metadata** after Start; select GLB/glTF/KTX2/HDR; verify counts, buffers, accessors, extensions, texture link to `fixture.png`, KTX2/HDR dimensions, and enabled **Download** for validated original files.
- Element Inspector: select `#sample` in native Elements, return to FrilLens, click **Inspect selected**. Check computed CSS, `--accent` custom property, inherited parent styles, matched declarations, HTML/CSS reconstruction, and Copy/Save controls. Select the synthetic input and verify `SYNTHETIC_PRIVATE_INPUT` does not appear.
- Motion Inspector: click **Scan document** and verify `pulse-box` `@keyframes`, WAAPI `#waapi` animation, and `#sample` transition, SVG timeline bar, and cubic-bezier curve.
- Shader Inspector: Start, verify `/fixture.vert`, `/fixture.frag`, `/fixture.wgsl`, `<script type="x-shader/...">` tags, and optional **Enable runtime hook** -> **Render WebGL frame** -> **Collect runtime**. Verify hook uninstalls on Stop/navigation.
- GPU Inspector: **Scan canvases** (`#gl-canvas` `120×80`), **Measure rAF cadence**, **Start capture** -> **Render WebGL frame** -> **Stop capture**, and **Export JSON**.
- Verify permissions (`activeTab`, `scripting` only; zero host permissions), light/dark themes, and EN/KO/JA localization.

## Observed Chrome 159 verification evidence (sandboxed environment)

- **Browser & OS:** Google Chrome for Testing `159.0.8154.6` on macOS (`arm64`), tested against `.output/chrome-mv3`.
- **Verified in Chrome 159:**
  - Unpacked extension installation succeeded (caught and fixed invalid hyphenated Chrome i18n keys `shaderSource_dom-script` / `shaderSource_runtime-hook` -> underscore names, and added key-format enforcement to `tests/locales.test.ts` and `scripts/verify-manifest.mjs`).
  - `devtools.html` loaded and registered the `FrilLens` DevTools panel.
  - `panel.html` opened inside DevTools and switched cleanly across all 5 views (`Asset Explorer`, `Element Inspector`, `Motion Inspector`, `Shader Inspector`, `GPU Inspector`) with `0` runtime exceptions (`Panel runtime errors: []`).
  - `popup.html` rendered cleanly in both light (`rgb(255, 255, 255)`) and dark (`rgb(23, 23, 23)`) color schemes and safely gated non-HTTP tabs.
  - Reloading the inspected page triggered DevTools navigation cleanup (`Stopped`).
- **Environment blocker (incomplete gate):**
  - Chrome's sandboxed `NetworkService` inside this execution environment stalled on `http://127.0.0.1:4178/` (`NetworkDelegate::NotifyBeforeURLRequest` received no response, even though host `curl` reached `http://127.0.0.1:4178/`).
  - Top-level `data:` URLs cannot be evaluated by `chrome.devtools.inspectedWindow.eval` without host permissions (`E_FAILED: Permission denied`).
  - Therefore, live HTTP loopback inspection (`http://127.0.0.1:4178/`) in an unsandboxed desktop Chrome session remains required before final release sign-off. Keep #5 open until completed.

## Visual Popup follow-up QA

- Scan a page with at least 30 mixed images: each visible accessible card should show a thumbnail without selecting it. Scroll to load more; verify two-job concurrency, cleanup on rescan and close, no stale preview and no additional permission prompt.
- Include extensionless URLs returning PNG/GIF/SVG, misleading filename extensions, same-origin Blob URLs and a cross-origin CDN with and without CORS. Verify type/size/filename update after validation, external requests only while explicitly ON, credentials/referrer omission and redirects rejected.
- Verify actual original GIF animation and bytes in details/export; thumbnails may be static. Check SVG security, keyboard, search, selection, ZIP and supported locales. Record browser evidence before closing #5.

## Minimal Popup follow-up

Verify OFF clears all results, ON scans including ordinary CORS external images, refresh is icon-only, no external preview explanation block, and valid static SVG with comments, presentation style and gradients renders. Confirm active SVG and external references remain blocked. Actual browser QA pending.

## SVG resolver regression fixture

With the fixture open, scan in Popup and DevTools. Confirm `sprite-arrow-drop-down.svg` and `sprite-sprite-check.svg` show actual graphics even though the source only defines them. Select the visible cross-root `use` icon: confirm the referenced symbol is included in the reconstructed code, root computed color is applied, and no network fetch occurs. Copy/download the reconstructed SVG and open it independently; verify Original SVG still shows the captured source. Verify the missing reference and cyclic definition do not produce exportable variants. Check sharp SVG previews and contrast for dark/light icons. Repeat filter/refresh/stop to check cleanup. This is a manual browser acceptance test, not a claim that it has already run.

## Computed SVG style QA

Scan the synthetic progress-fixture in both Popup and DevTools. Confirm its CSS-only stroke, width, color and opacity are reflected in the reconstructed SVG and that the original source remains separate. With reduced motion off, verify the supported linear numeric opacity animation replays for at most 20 iterations in the image and exported SVG. With reduced motion on, confirm a static snapshot. Test local gradients, unsupported filters, malformed animation values and session cleanup. Actual Chrome acceptance must be recorded separately.

## Design SVG regression

Scan the 142×142 synthetic design with gradient, mask, multiply blend and bounded local shadow primitives in both views. Confirm the SVG renders; download and independently open it. External filter URLs, feImage, scripts, oversized regions and blur values must remain rejected. Actual Chrome QA remains required.

A network URL ending in `wood.svg` must display and save as `wood.svg`, ignoring query strings. ZIP entries preserve safe original names and suffix only collisions (including case-insensitive collisions).
