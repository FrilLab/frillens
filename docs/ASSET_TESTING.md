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
- DOM/CSS: `srcset`/`currentSrc`, `video poster`, multiple backgrounds and `::before`/`::after`. Click **Add dynamic images** and **Scan DOM**. Preserve log and navigate: previous-document state must clear; same-origin navigation resumes within the original deadline, cross-origin stops.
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

## Automated Chromium & MV3 DevTools E2E suite (`scripts/verify-chromium-e2e.mjs`)

Run after `pnpm build`:

```sh
pnpm test:e2e
```

The automated Chromium E2E harness (`scripts/verify-chromium-e2e.mjs`, using synthetic loopback fixtures from `scripts/fixtures/assets.mjs` and `scripts/asset-fixture.mjs`) verifies:

- Direct Chromium pixel decode (`Image.decode()` + `<canvas>`) for 11 positive raster formats (RGB/RGBA/indexed/interlaced PNG, APNG, baseline & EXIF-rotated JPEG, lossy & animated WebP, AVIF, GIF), plus WebCodecs `ImageDecoder` multi-frame progression on APNG/WebP/GIF, WebGL1/WebGL2 shader compile/link/draw pixel output, explicit WebGPU feature detection, and adversarial SVG XSS/network-trap isolation.
- Live unpacked `.output/chrome-mv3` DevTools extension:
  - Asset Explorer SHA-256 original file fidelity (`fixture.png`, `wood.svg`), extensionless generic-MIME promotion (`extensionless-png` on `/network.html`), decompression bomb blocking (`bomb.png`), open Shadow DOM / `::marker` / `border-image-source` / same-origin `<iframe>` discovery (`/dom-coverage.html`), complete multi-file `fixture.gltf` package ZIP download containing exact `fixture.bin` and `textures/albedo.png` bytes, `fixture.glb` embedded PNG extraction, and `fixture.ktx2` `Validated payload` verification.
  - Motion Inspector (`pulse-box`), Shader Inspector (inline + runtime-hook collection + clean hook teardown), GPU Inspector (live polling draw counters + clean hook teardown), and Popup light/dark rendering with `0` console/page errors.
- Manual desktop Chrome interactive toolbar gesture (`#5`) remains noted separately because Chrome restricts programmatic `activeTab` popup grants without an interactive toolbar click.

Run after `pnpm build`:

```sh
node scripts/verify-svg-chromium.mjs
```

- **Environment verified:** macOS (`arm64`), Chrome/Chromium `159.0.8154.6`, unpacked `.output/chrome-mv3`.
- **Verified in live Chrome DevTools + Chromium:**
  - Direct Chromium `Image.decode()` + `<canvas>` pixel coverage verified for `fixture.svg` (24×24), `wood.svg` (142×142 circular gold design), `frillens-regression-128.svg` (synthetic 135-element / 7-filter / 50+ primitive SVG), `embedded-raster.svg` (48×48), `animated-standalone.svg` (40×40), and `frillab-mascot.svg` (112×150).
  - Adversarial SVG isolation verified in Chromium (`window.__xssTriggered === false`, external trap HTTP server requests `=== 0`, `<foreignObject>` canvas taint detected).
  - Unpacked MV3 DevTools `FrilLens` panel loaded on `http://127.0.0.1:4178/`, recorded HAR network responses and DOM assets, rendered sharp thumbnails with nontransparent pixels for all valid SVG fixtures (`wood.svg`, `frillens-regression-128.svg`, `embedded-raster.svg`, `animated-standalone.svg`, `fixture.svg`, `data-15.svg`, `sprite-arrow-drop-down.svg`, `sprite-sprite-check.svg`, `inline-20.svg` cross-root `<use>`, `inline-21.svg` `currentColor`, `inline-23.svg` 142×142 inline design, `inline-24.svg` CSS-dependent progress ring).
  - `unsupported.svg` (`<foreignObject>`) gated as `Export restricted` and excluded from ZIP export; `inline-22.svg` (missing `#missing-sprite`) reported `Rendering failed`.
  - Individual download preserved exact original `wood.svg` bytes and filename; one-click ZIP download produced `frillens-assets.zip` containing `wood.svg` and `frillens-regression-128.svg` without `unsupported.svg`.
  - Filter switching reset selection, `Stop` cleared all results, all 5 DevTools views switched with `0` page/console errors, and `popup.html` rendered cleanly in light and dark themes with `0` console errors.
  - Note: automated live `popup.html` ON click against an active HTTP tab remains gated by Chrome's user-gesture requirement for `activeTab` outside interactive toolbar click; Popup logic (`createPopupSession`) shares the identical DOM scanner (`collectDocumentAssets`) and SVG core (`lib/assets/svg/*`) verified in DevTools and unit tests.

## Tab-scoped Quick Mode acceptance (pending actual Chrome)

ON in tab A, close Popup, load/remove an image, reopen and verify URL candidate and ON state. Same-origin reload while closed must restart observation on completion; tab B remains OFF. Cross-origin navigation, restricted pages, closing/removing a tab, extension worker suspension/restart and rapid OFF/ON must not leak detection to another origin or tab. OFF must clear page observer/listeners/timers and stored intent; expiry clears metadata, reopening renews. Compare Network while Popup is closed: no observer-induced requests or response body reads. Verify existing preview CORS/credentials policy and DevTools recorded-response behavior remain unchanged. Test actual production manifest permission prompt, no host access, no webRequest/debugger. Record browser/OS/commit and evidence separately from unit tests.

## Missing response body recovery (pending real Chrome)

Start Asset Explorer on a test page referencing a synthetic cross-origin `wood.svg`. With DevTools open, reload on the same origin and verify inspection resumes without old HAR entries. Confirm a readable HAR body takes precedence; when HAR content is missing but the exact current-page resource exists, verify native preview and safe export. Check query variants and ambiguous matches are not substituted, missing bodies remain unavailable, no extra HTTP replay occurs, and Stop/navigation during pending reads discards late results. Verify Popup reports observed HTTP errors and timeout vs fetch failure (CORS, redirect and other fetch errors may be indistinguishable). Cross-origin page navigation must stop the session. Record actual browser evidence; mocked Chrome APIs do not prove this recovery works on every site.

## Popup tab controls (pending actual Chrome)

Verify Refresh opens three actions: rescan does not navigate; Reload page calls tabs.reload with bypassCache false; Reload without cache passes true. Reload operates only on the currently active supported HTTP(S) tab. Detection OFF stays OFF; existing ON intent survives same-origin reload. Open Chrome DevTools in tab A and verify the terminal icon detects the FrilLens DevTools page for A only, not tab B; close DevTools and reopen the popup to confirm not detected. The icon displays a shortcut hint, never claims to open DevTools or select a panel. Verify multiple open DevTools, popup closure, unavailable message receiver, keyboard focus and all three locales. No added permissions.

## Quick Mode recorded bridge / host grant (pending actual Chrome)

Use two distinct loopback hosts with a synthetic wood.svg served without CORS. With DevTools open (FrilLens panel need not be selected) and Quick Mode ON, verify network-only and DOM image discovery, exact query matching, recorded-body preview and safe export without extra HTTP requests. Close DevTools: verify normal CORS failure, show grant only for an observed external DOM image, deny/reopen, then explicitly grant exact host and verify credentialless extension read and original safe export. Revoke the permission and retry; no unauthorized read. Ensure other tabs, other origins, old timeOrigin, OFF, navigation and late replies cannot supply data. Verify no debugger, no all-sites required permission, no remote requests for network-only candidates, no persisted bodies. Verify worker suspension/reconnect and actual cross-context port behavior. Record browser/OS/commit and results; mocks are not evidence of actual Chrome success.

## Native preview and original download (real Chrome pending)

Use two local HTTP origins with an image/SVG response that has no Access-Control-Allow-Origin. ON must show the observed cross-origin image thumbnail and detail via img, with DevTools closed and no host grant; read/ZIP must not claim success without bytes. Explicit original download must request Chrome's save dialog independently of read failure, preserve a safe filename, and report initiation rather than completion. Check final downloaded MIME/content manually. Verify known invalid/restricted/oversize images cannot use raw download, unknown extensions use browser naming, same-origin navigation/OFF clears URL eligibility, network-only records do not trigger automatic native requests, and no untrusted SVG executes in preview. Check actual W3Schools wood.svg, gold.svg, diamond.svg; document server denial/expiry, optional host grant and ZIP success separately. Browser-managed cookies/redirects and native decode limits are documented exceptions to the validated reader policy.

## Shared Side Panel and platform help (real Chrome pending)

Open Side Panel from the Popup with a click (Chrome 116+); verify the same asset grid, filter, SVG detail, individual download and ZIP actions, responsive width and no nested fixed-height grid. Verify ? hover and keyboard focus display Mac or Windows/Linux/ChromeOS shortcut only; unsupported platform falls back to browser menu guidance. With Side Panel open in window A, switch to tab B: clear selected assets, object URLs and pending batch; no automatic ON or host grant. Invoke toolbar icon in B and turn ON if needed; verify ON/OFF changes propagate to both views. Switch back to A and restore its own existing intent. Test cross-origin navigation, tab removal/replacement, two browser windows, rapid switching while a read is pending, and restricted pages. Confirm no extra permission beyond sidePanel, DevTools remains manual, and the generated manifest includes sidepanel.html. Record real browser evidence separately.
