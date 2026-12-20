# Real Chrome smoke test (#5)

> **Transition reference:** The current development tree still contains Video/Audio and Full/DevTools implementations. This document describes that existing behavior, not the target public product. Advanced feature development is frozen in this repository; see [AGENTS.md](../AGENTS.md) and [ROADMAP.md](ROADMAP.md). Keep applicable safety requirements and existing checks until a reviewed separation PR removes the corresponding code.

## Asset-only release acceptance (pending separation)

The release candidate must pass the applicable native Popup and docked Side Panel tests for image, SVG, animated images, sequences, GLB/glTF, HDR/KTX2, materials and fonts. Verify selective discovery, permission denial/revocation, navigation and OFF cleanup, large-raster validation, model range/prefix acquisition, original and derived exports, ZIP cancellation/commit and en/ko/ja. Inspect the actual ZIP and module inventory for absence of advanced-only executables. Preserve historical evidence with its original commit; run fresh QA after the separation PR. Until then, the existing commands and requirements below still apply.

## Choose the build under test (pre-separation)

- Quick release: `pnpm zip && pnpm verify:manifest`, then `pnpm test:processing --phase4` and `pnpm test:e2e`. The processing test prepares large-media fixtures for the E2E run. Evidence lands in `.output/processing-chromium.json` and `.output/chromium-evidence.json`.
- Full internal: `pnpm zip:full && pnpm verify:manifest:full`, then `pnpm test:e2e:full`. Evidence and diagnostics land under `.output/full/`. Standalone DevTools probes `node scripts/verify-svg-chromium.mjs` and `node scripts/verify-w3schools-chromium.mjs` use the Full unpacked directory too. The public-site probe is supplementary.
- Native Quick automation triggers Chrome's action on the fixture tab and exercises the real toolbar Popup and docked Side Panel from the unmodified Quick package. Detached extension pages with loopback grants test detailed rendering and handoff separately. Physical permission prompts, native picker confirmation and cancellation, and manual dashboard acceptance remain release gates on the exact candidate commit.
- The historical DevTools and recorded-resource cases below apply to Full. Run Quick with the recorded bridge absent. Check that normal observed image, media, font, texture and model reads work and that no recorded-resource actions, status messages or help appear. Quick has no HAR-only discovery or recorded glTF dependency resolution.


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
- Responsive discovery: use `img[srcset]`, `picture > source[srcset]`, native lazy loading and explicit `data-src`/`data-srcset`/`data-original` attributes. Confirm all bounded explicit HTTP(S) variants are separate candidates, descriptors are advisory, visible known-format variants use the bounded verification queue; unknown/over-limit variants do not trigger automatic reads, failed candidates are not retried automatically, and successful acquisition or a later page load promotes the same URL/ID. Check comma-bearing URLs, invalid descriptors, duplicates, non-image source tags, OFF/navigation, and the declared-width sort in both surfaces. No URL rewriting or forced loading.
- DOM/CSS: `srcset`/`currentSrc`, `video poster`, multiple backgrounds and `::before`/`::after`. Click **Add dynamic images** to produce a new recorded request. For a fresh scan, use **Reload without cache**. Preserve log and navigate: previous-document state must clear; same-origin navigation resumes within the original deadline, cross-origin stops.
- Data and Blob: base64 GIF, percent-encoded SVG, existing same-document Blob GIF; read only selected Blob, revoke it and confirm failure. No HTTP replay. Check unknown MIME, oversize, and active SVG rejection.
- Batch ZIP: select three supported assets, **Download** once. Verify filenames are flat/unique and bytes preserved, failures reported. Cancel, change selection, switch views, or stop mid-preparation. Verify the master checkbox selects all visible eligible unsubmitted assets, unchecking clears all, partial selection is indeterminate, and changing category or search clears selection and preview, including pending SVG reads. Verify a single click starts ZIP download without a second confirmation in the extension.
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

- Scan a page with at least 30 mixed images: each visible accessible card should show a thumbnail without selecting it. Scroll to load more; verify two-job concurrency, cleanup on reload and close, no stale preview and no additional permission prompt.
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

Run after `pnpm build:full`:

```sh
pnpm test:e2e:full
```

The automated Chromium E2E harness (`scripts/verify-chromium-e2e.mjs`, using synthetic loopback fixtures from `scripts/fixtures/assets.mjs` and `scripts/asset-fixture.mjs`) verifies:

- Direct Chromium pixel decode (`Image.decode()` + `<canvas>`) for 13 positive raster fixtures (RGB/RGBA/indexed/interlaced PNG, APNG, baseline & EXIF-rotated JPEG, lossy & animated WebP, AVIF, GIF, BMP, ICO), plus WebCodecs `ImageDecoder` multi-frame progression on APNG/WebP/GIF, WebGL1/WebGL2 shader compile/link/draw pixel output, explicit WebGPU feature detection, and adversarial SVG XSS/network-trap isolation.
- Live unpacked `.output/full/chrome-mv3` DevTools extension:
  - Asset Explorer SHA-256 original file fidelity (`fixture.png`, `wood.svg`), extensionless generic-MIME promotion (`extensionless-png` on `/network.html`), decompression bomb blocking (`bomb.png`), open Shadow DOM / `::marker` / `border-image-source` / same-origin `<iframe>` discovery (`/dom-coverage.html`), complete multi-file `fixture.gltf` package ZIP download containing exact `fixture.bin` and `textures/albedo.png` bytes, `fixture.glb` embedded PNG extraction, and `fixture.ktx2` `Validated payload` verification.
  - Motion Inspector (`pulse-box`), Shader Inspector (inline + runtime-hook collection + clean hook teardown), GPU Inspector (live polling draw counters + clean hook teardown), and Popup light/dark rendering with `0` console/page errors.
- Quick has a separate native toolbar and docked-panel check. Interactive Chrome permission prompts and OS pickers remain separate.

Run after `pnpm build:full`:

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

Verify the single **Reload without cache** button calls `tabs.reload(tabId, { bypassCache: true })`. In DevTools it calls `inspectedWindow.reload({ ignoreCache: true })`. Double-click during initiation and verify a single reload. The page retains its website storage and sign-in. Reload operates only on the currently active supported HTTP(S) tab. Detection OFF stays OFF; existing ON intent survives same-origin reload. Open Chrome DevTools in tab A and verify the terminal icon detects the FrilLens DevTools page for A only, not tab B; close DevTools and reopen the popup to confirm not detected. The icon displays a shortcut hint, never claims to open DevTools or select a panel. Verify multiple open DevTools, popup closure, unavailable message receiver, keyboard focus and all three locales. No added permissions.

## Quick Mode recorded bridge / host grant (pending actual Chrome)

Use two distinct loopback hosts with a synthetic wood.svg served without CORS. With DevTools open (FrilLens panel need not be selected) and Quick Mode ON, verify network-only and DOM image discovery, exact query matching, recorded-body preview and safe export without extra HTTP requests. Close DevTools: verify normal CORS failure, show grant only for an observed external DOM image, deny/reopen, then explicitly grant exact host and verify credentialless extension read and original safe export. Revoke the permission and retry; no unauthorized read. Ensure other tabs, other origins, old timeOrigin, OFF, navigation and late replies cannot supply data. Verify no debugger, no all-sites required permission, no remote requests for network-only candidates, no persisted bodies. Verify worker suspension/reconnect and actual cross-context port behavior. Record browser/OS/commit and results; mocks are not evidence of actual Chrome success.

## Native preview and original download (real Chrome pending)

Use two local HTTP origins with an image/SVG response that has no Access-Control-Allow-Origin. ON must show the observed cross-origin image thumbnail and detail via img, with DevTools closed and no host grant; read/ZIP must not claim success without bytes. Explicit original download must request Chrome's save dialog independently of read failure, preserve a safe filename, and report initiation rather than completion. Check final downloaded MIME/content manually. Verify known invalid/restricted/oversize images cannot use raw download, unknown extensions use browser naming, same-origin navigation/OFF clears URL eligibility, network-only records do not trigger automatic native requests, and no untrusted SVG executes in preview. Check actual W3Schools wood.svg, gold.svg, diamond.svg; document server denial/expiry, optional host grant and ZIP success separately. Browser-managed cookies/redirects and native decode limits are documented exceptions to the validated reader policy.

## Shared Side Panel and platform help (real Chrome pending)

Open Side Panel from the Popup with a click (Chrome 116+); verify the same asset grid, filter, SVG detail, individual download and ZIP actions, responsive width and no nested fixed-height grid. Verify ? hover and keyboard focus display coverage and export guidance in Quick. In Full, verify the platform shortcut or browser menu fallback is also shown. With Side Panel open in window A, switch to tab B: clear selected assets, object URLs and pending batch; no automatic ON or host grant. Press ON directly in the Side Panel in B. With the URL hidden, verify the optional HTTP(S) all-sites permission disclosure and native Chrome prompt; deny first (OFF), grant next (ON), and verify ON/OFF changes propagate to both views. Existing activeTab or host grants must not trigger another prompt. Switch back to A and restore its own existing intent. Test cross-origin navigation, tab removal/replacement, two browser windows, rapid switching while a read is pending, and restricted pages. Confirm no extra permission beyond sidePanel, DevTools remains manual, and the generated manifest includes sidepanel.html. Record real browser evidence separately.


## Acquisition regression and live W3Schools evidence

Run the unpacked build on a headed Chrome for Testing installation. The Full automated fixture suite writes `.output/full/chromium-evidence.json`. The separate public-site probe writes `.output/w3schools-evidence.json`.

```sh
pnpm build:full
pnpm test:e2e:full
node scripts/verify-svg-chromium.mjs
node scripts/verify-w3schools-chromium.mjs
```

On Chromium 159.0.8154.6 (macOS arm64), the W3Schools homepage rendered all three resources. Each response was HTTP 200 with `image/svg+xml` and no `Access-Control-Allow-Origin`. Ordinary credentialless page fetches produced no readable response. In one initial run, HAR retained only the failed page-fetch record (status 0), and the exact loaded resource exposed no body. FrilLens still discovered each image and rendered its native URL. Running DevTools early enough to record navigation, including by using **Reload without cache** while inspection was ON, captured usable bodies. The existence of a Network row alone did not prove either API had bytes.

| Live resource | Website rendered and FrilLens discovered | Preview without bytes observed | HAR / loaded resource after reload | Sanitization | Native original | Validated file / ZIP |
| --- | --- | --- | --- | --- | --- | --- |
| [wood.svg](https://pathfinder.w3schools.com/images/leagues/wood.svg) | Yes | Yes | 9,060 / 9,060 characters | Unnecessary | Completed | Completed / completed |
| [gold.svg](https://pathfinder.w3schools.com/images/leagues/gold.svg) | Yes | Yes | 19,107 / 19,107 characters | Unnecessary | Completed | Completed / completed |
| [diamond.svg](https://pathfinder.w3schools.com/images/leagues/diamond.svg) | Yes | Yes | 29,277 / 29,277 characters | Unnecessary | Completed | Completed / completed |

Chrome also reported **Original download completed** for all three live URLs in a run without recorded bodies. The extension-context host prompt remains an open desktop acceptance item. A separate loopback Chromium fixture verifies the same browser-native path for a discovered cross-origin HTTP image. The fixture suite also checks SVG sanitization and preservation of local effects, query-specific identities, same-origin DevTools reload, original MP4 and WebM bytes, and metadata-only stream detection.

### Interactive acceptance for Popup and Side Panel

1. Install the built extension in desktop Chrome, pin FrilLens, and run `pnpm fixture`. Close DevTools. Open `http://127.0.0.1:4178/network.html` and click the pinned icon in Chrome's toolbar to grant temporary active-tab access. Toggle **ON** and select `cors-ok.png`, `cors-denied.png`, and `cdn-redirect.png`. Compare native previews, validated source availability and the explicitly labeled original download. Confirm Chrome completes the original download and reports any interruption in Downloads.
2. Select `cors-denied.png`, choose the offered host permission action, and deny it. Verify the native preview and eligible unverified download still work. Grant it on a second attempt. Reselect without reopening to verify reuse, then revoke the grant in Chrome's extension settings and repeat the source read. Verify visible state clears and Chrome offers a fresh grant only after the credentialless read fails. Chrome host patterns apply across all ports on that hostname; the fixture uses different origins on ports 4178 and 4179.
3. Open the Side Panel from Quick Mode and repeat steps 1–2 with DevTools closed. Switch to a fresh tab, verify OFF, and return to the opted-in tab. Use the cache-bypassing button with ON and with OFF. Open the site on port 4179 and verify the cross-origin transition clears detection. Start a source read or ZIP, switch OFF before it completes, and verify no stale preview or export appears.
4. Open DevTools before reloading the fixture, leave the Network panel selected, and open Quick Mode again from the toolbar. Select an observed image to verify the recorded bridge uses current-document bytes while FrilLens's DevTools tab is hidden. Select the FrilLens panel and repeat after Reload, then navigate cross-origin and verify Stop. Try `/media.html` to distinguish complete WebM/MP4, same-document video Blob and MediaSource.
5. Repeat the toolbar and optional-host procedure on `https://www.w3schools.com/` using the three actual URLs in the table. With DevTools closed, verify native preview, permission denial, extension-context acquisition after granting, native download completion in Chrome, validated individual export and ZIP. Revoke the grant and confirm a credentialless read is required again.

The automated harness does not exercise the trusted toolbar click or Chrome's interactive extension-permission prompt. Record those outcomes separately before marking interactive acceptance complete.

### Quick Mode detail layout

On desktop Chrome at the default UI zoom, open Quick Mode with detection ON and scroll the asset grid. Select an inline SVG. Verify the detail replaces the grid without increasing the 400px-wide, maximum 580px-high compact popup; the close button and download controls remain visible while scrolling long SVG source text. Close details and verify the list scroll position, filter, search and checked assets remain intact. Repeat with a raster image, a reconstructed SVG offering PNG, and a cross-origin asset offering an unverified original. Verify every displayed download action has a nonempty label and does not overlap in en/ko/ja. Repeat in a narrow Side Panel, then switch tabs or turn detection OFF during a source read and verify stale details do not reappear. SVG source remains read-only; no permission or export policy changes are intended.

### Compact asset metadata and selection summary

Verify each Quick Mode tile displays format, intrinsic dimensions in px, and bytes (B/KiB/MiB). Native thumbnail decoding fills missing dimensions without fetching source bytes. Existing resource timing body size is advisory; missing or withheld size stays unknown until a validated read. Select assets and verify the count uses the visible eligible selection capacity, with known byte subtotal plus an unknown marker if needed. The compact limit disclosure moves to the selection tooltip; Use up to 200 entries and 25 MiB per part for the Blob fallback. A compatible Side Panel save picker accepts up to 256 MiB of validated input in a single file-backed ZIP. Test cross-origin timing restrictions and switching tabs.

### Independent Quick Mode activation

Open the Side Panel directly from Chrome without invoking the toolbar action on a fresh HTTP(S) tab. Verify ON is available despite the hidden URL and explains the optional all-sites grant. Deny and verify OFF/no scan; allow and verify the same active tab starts without Popup. Switch to a new tab: remain OFF until explicit ON; reuse the grant. Switch tabs or navigate during the native prompt and verify stale activation cannot enable the new tab. Test a known restricted page, same-origin reload, cross-origin navigation, revocation with both views closed, and existing external-image host permission requests while a detail is open. The normal toolbar activeTab flow must not request broader access. Interactive Chrome evidence remains required.

Quick Mode automatic verification: scan at least 25 accessible images and scroll through the grid. Confirm image 21 and later are checked, verified labels disappear, and blocked reads are not repeated. Select all and begin batch review; the same card status updates must reflect actual reads. With at least 25 observed ordinary media items, confirm sequential metadata-only HEAD probes continue beyond 20 without marking the media verified. Existing discovery bounds and memory/concurrency limits still apply.

Media size regression: inspect a complete ordinary MP4 of approximately 24 MiB. Confirm the body is eligible for the 32 MiB media cap, the session can reserve and retain it, and the Verified badge still requires the complete-body container and browser checks. Above 32 MiB, eligible same-origin ISO media or WAV can report container coverage and use **Save structure-checked file** in supported Side Panel contexts. Eligible URLs also retain the consented native original path. Images retain the 5 MiB cap. Actual CORS, timeout, codec and recorded-response availability can still prevent verification.

## Worker and WASM processing

`pnpm test:processing` launches the packaged extension in Playwright Chromium. Install Chromium with `pnpm exec playwright-core install chromium` and provide FFmpeg with libx264 and `unzip`. The harness generates its own playable FFmpeg fixtures under ignored `.output/`. It checks the packaged Worker and WASM ABI, MediaInfo, Chromium H.264 decoding, MP4/WebM/MOV/MP3/WAV/FLAC structure checks, MP4 streams near 32 MiB and at 50 and 100 MiB, unknown and mismatched lengths, truncated input, stream cancellation, PNG metadata, GLB geometry, HDR estimates, rejection of Full-only shader jobs, and a mixed ZIP checked independently with `unzip -t`. It exercises the Worker from an actual extension page. Trusted toolbar permission prompts and the OS save picker still require interactive testing.

Use `pnpm test:processing --benchmark` for a local comparison with the contemporaneous TypeScript validation, metadata and ZIP paths in a temporary unpacked extension. The baseline compares computation paths on identical inputs; it excludes DevTools acquisition, rendering and file output. Results are recorded in `.output/processing-chromium.json`.

Sample run on Apple Silicon macOS, Playwright Chromium, loopback server, single observations:

| Workload | TypeScript main thread | Worker |
| --- | ---: | ---: |
| 25,291,672-byte MP4 container validation | 28.6 ms | 14.0 ms warm |
| 104,871,990-byte sequential MP4 | Complete-body cap | 430.7 ms, including loopback transfer |
| 12 MiB GLB detail | 4.6 ms | 11.8 ms |
| 20 small PNG headers | 0.4 ms, dimension checks | 5.5 ms, richer detail and 20 messages |
| 24 MiB MP4 and repeated CSS in ZIP | 1,539 ms; 1,531 ms main-thread long task | 60 ms, streamed sink |

The mixed ZIP shrank from 25,317,490 to 25,292,033 bytes. WASM initialization took 26.5 ms, cold Worker validation took 37.6 ms, and a stalled stream acknowledged cancellation in 1.9 ms in this run. No long task was observed for the sampled warm Worker media or image jobs. The ZIP Worker time includes message transfer and a counting sink, not OS file writes. The production Quick Mode scripting bridge adds Base64 overhead to streaming that the loopback Worker benchmark does not include. Process peak memory was not measured. The resource reservation, chunk sizes and parser state limits are documented in [Architecture](ARCHITECTURE.md).


### Phase 2 integration

Run `pnpm test:processing --phase2 --benchmark` for the 250/500 MiB playable MP4 fixtures, WAV stream validation, a 96 MiB GLB metadata read, and file-backed output. The extension harness writes a 50 MiB MP4 to a private test file and checks SHA-256 against the original. It attempts a truncated overwrite and checks the prior file survives. It writes 50, 100, and 250 MiB archives with entries over 25 MiB and 1 MiB of compressible text, then runs `unzip -t` on each. The file harness uses browser-managed test storage for deterministic automation. Manually check that the real Side Panel save picker opens from the user gesture and that cancellation, tab changes, and destination write failures abort a pending save.

Run `pnpm test:e2e` for Quick and `pnpm test:e2e:full` for Full. DevTools renders an animated textured GLB to real WebGL2 pixels, switches wireframe and mesh visibility, scrubs animation, releases the viewer after context loss, opens embedded texture channels, previews HDR and uncompressed KTX2, and checks isolated WOFF preview and original download. Full also verifies packaged WGSL Worker workgroup analysis, Shader search and GPU capture diagnostics. The harness records browser evidence under ignored `.output/`.

Sample Phase 2 run on Apple Silicon macOS with Playwright Chromium. Each time in the table comes from one observation. File-backed timing includes writes and file close. The mixed ZIP counting-sink row measures computation and transfer without file writes.

| Workload | TypeScript reference | Phase 2 |
| --- | ---: | ---: |
| 24 MiB MP4 validation | 18.5 ms | 14.9 ms warm Worker |
| 20 PNG header inspections | 0.4 ms for dimensions | 6.5 ms for richer metadata and 20 Worker replies |
| 12 MiB complete GLB detail | 3.2 ms | 15.6 ms Worker |
| 96 MiB GLB layout and JSON | Complete-body cap | 5.4 ms |
| Playable MP4, 100 and 500 MiB sequential | Complete-body cap | 520 and 1,501 ms |
| 50 MiB MP4 transactional file | — | 492 ms |
| 24 MiB MP4 and repeated CSS ZIP, counting sink | 1,596 ms, including a 1,580 ms main-thread long task | 54.6 ms |
| 50, 100, and 250 MiB file-backed ZIPs | 25 MiB input per part | 127, 228, and 607 ms |
| Textured, animated GLB first pixels | — | 1,082 ms in the DevTools harness, including UI settling |

The bundled core WASM is 198,325 bytes. The unpacked extension is about 4.90 MB and the ZIP is 1,658,384 bytes. Core WASM initialization took 15.3 ms, cold Worker media validation took 49.5 ms, and cancellation took 0.6 ms. A separate run wrote the 250 MiB ZIP in 1,200 ms. Disk and browser cache state can affect those figures. The app's 1 MiB slices, parser state, and session reservations describe active input budgets. Peak browser process and GPU memory were not measured.

## Phase 3 integration and release checks

Run `pnpm test:processing --phase3 --benchmark` for the actual packaged Worker, bounded MP3, a 100 MiB HTTP GLB and same-origin byte ranges, and transactional files. The GLB test reads through a real browser page and sends those exact samples to the packaged extension Worker. It rejects a changed precondition and verifies metadata-only coverage. `unzip -t` independently checks archives up to 512 MiB of input, plus an archive containing independently streamed 50 and 100 MiB MP4 entries. The latter test verifies both entry SHA-256 digests against the originals and checks rollback after a truncated second entry. The browsers use private test storage as the file destination.

Desktop `pnpm test:e2e:full` renders the original animated fixture, a 24 MiB local GLB with physical material extensions, and a Meshopt fixture whose degenerate fallback cannot produce visible triangles. It opens an external glTF using recorded BIN and texture responses, previews a variable WOFF2 in the isolated font document, confirms original download, and checks observed buffer calls and instrument cleanup. Renderer and source test assets are synthesized locally.

### Native Side Panel picker acceptance

1. Generate the playable fixtures with `pnpm test:processing --phase3`. Run `pnpm fixture`, load the build in regular Chrome, and visit `http://127.0.0.1:4178/large-media.html`.
2. Open the docked FrilLens Side Panel, activate Quick Mode, and select the 50 MiB file. Choose **Save structure-checked file**. Confirm the system dialog opens on the click, save to a temporary directory, and compare SHA-256 with `.output/processing-fixtures/50-mib.mp4`.
3. Select both videos and choose **Download (ZIP)**. Verify one ZIP with both entries using `unzip -t` and compare the extracted hashes. Repeat and cancel the dialog. Confirm no completion message appears.
4. Repeat with an existing throwaway destination. Cancel or navigate to another origin during transfer, then confirm the prior file remains intact. Repeat with tab switching and closing the Side Panel. Exercise denied write access, disk-full or write failure in a disposable directory, and browser shutdown when practical. The application handles create, write, and commit failures separately from content validity.
5. Repeat ordinary image, SVG, and 24 MiB video exports. Check both themes, keyboard navigation, and en/ko/ja. Separately exercise the trusted toolbar and host permission dialogs.

### Comparable local benchmark sample

The baseline is the merged Phase 2 main commit. Values below are individual local measurements with Playwright Chromium on Apple Silicon. File times include the test file write and commit, and transfer includes loopback HTTP.

| Workload | Phase 2 | Phase 3 |
| --- | ---: | ---: |
| Warm 24 MiB MP4 Worker validation | 18.6 ms | 14.0 ms |
| 100 MiB MP4, sequential | 379 ms | 366 ms |
| 500 MiB MP4, sequential | 1,012 ms | 1,102 ms |
| 50 MiB exact-byte file save | 287 ms | 337 ms |
| 20 PNG metadata jobs | 4.7 ms | 6.9 ms |
| 100 MiB website GLB | no range path | 1,772 bytes transferred for layout and JSON |
| 512 MiB input to file-backed ZIP | above cap | 1,090 ms |
| Two streamed MP4s to one file-backed ZIP | no streamed entries | 1,063 ms |
| Extension ZIP | 1,658,559 B | 1,794,355 B |
| Core WASM | 198,325 B | 514,737 B |

The observed cancellation round trip was 0.2 ms. CDP sampled approximately 9.37 MB of main-page JavaScript heap before the run and 5.12 MB after it. The separately initialized WASM benchmark instance started with 1.25 MB of linear memory. These are samples of specific contexts, with no inference about peak browser memory, GPU memory, or Worker heap. Keep the full evidence in `.output/processing-chromium.json` and `.output/chromium-evidence.json`.


The public-site smoke harness inspected the existing W3Schools SVG examples in desktop Chromium. Native preview and recorded-body safe export were available. The harness did not confirm completion of the direct original downloads in this run. Public formats and host permission behavior depend on the current site and browser state.

## Automated test scheduling

The full packaged Chromium processing and desktop E2E suites run in the separate Browser QA workflow on a nightly schedule and manual dispatch. Run both suites for the exact release candidate; run targeted or full browser checks for risky browser, security, processing and rendering changes. The required fast PR check retains native/TypeScript tests, package and manifest validation without installing Chromium or FFmpeg.

## Phase 4 release acceptance

Run the existing fast gates with the current Node 22 LTS line and the lockfile, then run `pnpm test:processing --phase4 --benchmark` and `pnpm test:e2e` against that same Quick build. Run `pnpm test:e2e:full` against the separate Full build. Browser QA remains a separate scheduled and manually dispatched workflow. The Phase 4 processing suite includes a real 1 GiB ZIP32 input written to Chrome private test storage. It reads the resulting file with `unzip -t`. The streamed-media archive includes a chunked HTTP response without a declared length and verifies both extracted SHA-256 hashes against the two source files. Truncation and incorrect declared size must preserve the existing destination.

The desktop suite exercises the unpacked production DevTools panel. The additional Quick Mode tests use the packaged scripts in detached Chrome windows with a fixture-only loopback grant and a test window lookup. This allows the website tab to stay active and each view to draw pixels while it is visible. The handoff uses the actual Side Panel API and shared extension storage. Native toolbar Popup lifetime and native OS destination dialogs still require interactive acceptance.

| Operation | Popup | Side Panel | Verification scope |
| --- | --- | --- | --- |
| ON/OFF, discovery, refresh, search, filter, selection | Direct | Direct | Same application and retained observer. Desktop tests cover ON in either view, late images and model timing entries, and selection isolation. Full discovery matrix remains open. |
| Image/SVG, copy, audio/video, binary details and verified export | Direct for supported assets | Direct for supported assets | Browser fixtures cover raster and SVG pixels, ordinary media export and original completion. Small detail reports share only exact captured-byte identities. Full cross-view copy and playback coverage remains open. |
| 3D rendering, animation, texture and font inspection | Direct for admitted sources | Direct for admitted sources | Both surfaces share the same lazy components. Desktop tests exercise real WebGL2 pixels and the animation timeline, KTX2 pixels and isolated WOFF2 sampling. |
| Original HTTP(S) download | Chrome after consent | Chrome after consent | Accepted browser downloads can continue after view closure. Completion is read from Chrome by ID. View-owned local Blob exports retain their URL until completion or cancellation. |
| Ordinary ZIP selection and bounded parts | Direct | Direct | Independently read ZIP fixtures remain part of Browser QA. |
| Large media inspection | Direct when supported. Side Panel is recommended above 256 MiB of known work | Direct | Container inspection is bounded through EOF and differs from complete-body verification. |
| Transactional media export and large ZIP | Direct if the picker works. Required handoff if Chrome rejects Popup file selection | Direct with a working picker | Native picker acceptance is open. Browser QA uses private test storage to check exact bytes, commit and rollback. Handoff restores selection without starting an export. |

### Native acceptance checklist

1. Install the exact candidate archive as an unpacked extension in regular desktop Chrome. From the toolbar Popup, turn on detection using activeTab. Repeat in the real docked Side Panel with a fresh site and exercise both decline and acceptance of the disclosed optional host prompt. Verify navigation, SPA route changes, permissions removal and OFF clear stale selection.
2. In both native surfaces, exercise model controls, image copy, video and audio playback, focus, narrow scrolling, reduced motion, both themes and en/ko/ja. Use the synthetic fixtures to capture the listing screenshots.
3. From the toolbar Popup and the real docked Side Panel, request **Save structure-checked file** and a large **Download (ZIP)**. Verify the resulting bytes. On a Popup picker error, confirm the handoff and check that its destination control requires a new click. Close each view during writing and check rollback. Also try cancelling the chooser, rejecting a write and finalizing into an existing disposable file.
4. Confirm Chrome continues an eligible original HTTP(S) download after closing the initiating view. Check interrupted and blocked downloads in Chrome Downloads. Repeat the public-site smoke test with an eligible original to confirm completion.

The public-site smoke test against the W3Schools homepage discovered and decoded three SVG image resources. After a reload, DevTools exported all three from recorded bodies. The site did not expose a normal cross-origin read to this setup and the smoke test could not confirm the original native downloads. Synthetic fixtures independently exercise completion. [W3Schools homepage](https://www.w3schools.com/)

### Phase 4 local measurements

The comparison uses Apple Silicon and the packaged Chromium 159 Worker. The merged Phase 3 baseline is `c2f7fff`. Local Phase 4 runs used Chrome private test storage and loopback HTTP. Times include scheduling, browser transfer and filesystem effects where applicable.

| Workload | Phase 3 sample | Phase 4 measured range |
| --- | ---: | ---: |
| 24 MiB TypeScript ZIP path | 1,462 ms | 93–122 ms |
| Warm 24 MiB MP4 Worker validation | 21 ms | 17–18 ms |
| 500 MiB MP4 sequential inspection | 1,566 ms | 1,187–1,578 ms |
| 512 MiB input to file-backed ZIP | 1,250 ms | 2,147–2,963 ms |
| 1 GiB input to file-backed ZIP | Out of bounds | 1,805–6,143 ms |
| 150 MiB of two streamed MP4 entries | 1,280 ms | 1,205–6,540 ms |
| 100 MiB website GLB | 1,772 B over stable ranges | 1,772 B over stable ranges or 65,536 B sent by the sequential server |

The compact and expanded test windows reached their enabled controls in median times of 63 ms and 29 ms respectively over three opens. Late discovery took about 2.36 seconds including the fixture requests and polling. The two small-model views drew 5,742 and 5,252 nontransparent pixels respectively. Explicit rendering of the website model above 24 MiB drew 5,742 pixels. Both isolated WOFF2 samples and both 16-pixel uncompressed KTX2 fixtures rendered. Chrome completed a Popup original download and the Side Panel recovered its status.

During the 1 GiB writes, CDP sampled about 5.0–5.3 MB of main-page JavaScript heap. The summed live descendant-process RSS reached approximately 406–560 MB in these two runs, including shared pages counted by each process. The separate initialized WASM sample was 1.25 MB. These samples leave Worker heap, peak browser allocation and physical GPU memory unmeasured. File-backed timing varied enough to retain Side Panel guidance for large jobs.

The broader workload matrix, disk pressure, native dialog behavior and longer-lived renderer memory remain outside these local measurements. There is no duration-based estimate in the application.

## Static advanced thumbnails and sequences

Run `pnpm zip && pnpm verify:manifest`, then `pnpm test:e2e`. The extended public-surface test loads `/advanced.html` from the loopback fixture. It uses synthetic GLB, self-contained and external-resource glTF, HDR, supported and unsupported KTX2, an oversized GLB and a WOFF2 font. Raster fixtures include 18 positional render frames, a partial angular group, a complete explicitly numbered rotation and mismatched-dimension images. One positional frame arrives after initial discovery.

Use the Browser QA workflow for this milestone. It runs the packaged Quick and Full browser suites separately from the required fast PR checks. The dedicated advanced assertions use the production Quick bundles in separate visible extension windows with a loopback-only test grant. The native Quick test uses the unmodified manifest and real Chrome toolbar and Side Panel surfaces. The detached handoff test injects a Popup picker context error and uses a Chrome file handle in the Side Panel after a fresh click. An operating system picker still requires desktop acceptance.

- Enable detection explicitly. Scroll the 3D, Textures and Fonts filters. Check the 192 × 112 PNG output, unsupported placeholders, and the existing detail viewers. Repeat with a different preview background.
- In Images, visit the observed frames. Sequences should appear once four qualifying frames have been verified. Search should narrow the result while leaving the filter enabled. The individual images should remain in All and Images.
- In the sequence detail, navigate with the slider, keyboard and drag. Confirm that an explicitly complete rotation has angles and a partial rotation stays within the observed frames. A positional render group with complete numbering remains a candidate when the naming does not establish angle semantics.
- Save a sequence ZIP. Compare the order, filenames and bytes against the observed fixtures. For a file-backed archive, confirm the destination and finish the action in the Side Panel if Chrome requires a handoff.
- Switch OFF, change tabs and navigate to a different document while a job is eligible. Check that neither surface keeps an old thumbnail or frame. Exercise the Safe toggle and the existing unverified-original warning.
- Record actual new WebGL contexts, peak simultaneous thumbnail contexts, retained contexts/canvases, animation frames after the grid settles and the fixture's observed request counts. Use thumbnail/cache unit tests for deterministic byte caps and simulated late cancellation. The browser counters measure contexts and scheduling. They do not measure GPU allocation bytes.


### Local Chromium evidence

On macOS arm64 with Chrome 159.0.8154.6, the production-manifest test rendered GLB, HDR, RGBA8 KTX2 and WOFF2 thumbnails in the native Popup and docked Side Panel. The Side Panel navigated a validated rotation. The Quick browser suite also confirmed progressive arrival of the 18th positional frame, disabled and active category states, same-origin document replacement and OFF cleanup.

In the detached grid test, each surface created two thumbnail WebGL contexts, peaked at one active context and retained zero contexts and canvases after the jobs settled. The five encoded PNGs occupied 7,914 bytes per surface. Neither surface scheduled an animation frame during a 250 ms idle sample. Whole-view JS heap samples before and after the thumbnail runs were 26,421,872 and 22,761,848 bytes for Popup, and 32,636,880 and 20,084,452 bytes for Side Panel. These are snapshots of the full extension view and are sensitive to garbage collection. The oversized GLB was fetched only by the fixture page. Unsupported KTX2 was attempted once per detached view.

The Popup and Side Panel each exported four rotation PNGs in numeric order with bytes matching the originals. The six-frame archive restored through the document-scoped handoff and waited for a fresh Side Panel click. The simulated picker committed a 27,001,474-byte ZIP using a Chrome-managed writable handle. The native operating system picker was outside this run. The Full Profile Chromium regression and the Quick Phase 4 processing suite also passed locally.

Early runs exposed an outdated help-copy locator, Chromium's Blob-name reporting under Playwright, and a fixture request counter that combined native and detached sessions. The corrected tests check the current tooltip, capture the actual download API filename, and measure each browser scenario independently.


## Local compressed previews

Open `/compressed.html` on the fixture server. It supplies synthetic Draco GLB and self-contained glTF, a Draco GLB with embedded UASTC through `KHR_texture_basisu`, standalone ETC1S and UASTC KTX2, corrupted Draco, truncated KTX2 and oversized declarations. The files reuse the repository's generated triangle and raster. The Draco fixture was encoded with glTF Transform 4.2.1 (`draco --method sequential`). The KTX2 files were encoded with Khronos KTX Software 4.4.2 (`toktx --t2 --genmipmap --encode etc1s` and `toktx --t2 --genmipmap --encode uastc --zcmp 3`). They are distributed under the repository license.

The decoder distribution is pinned to Three.js 0.187.0. Draco and Basis Universal are licensed under Apache 2.0. The package includes their license and attribution in `decoder-licenses.txt`. The build verifies the original wrappers and WASM files against these SHA-256 values.

| File in Three.js | SHA-256 |
| --- | --- |
| `draco/gltf/draco_wasm_wrapper.js` | `8bb2952d2ba7d67e1414f8df819410cb0434a666be53f671fff75f68843d76f6` |
| `draco/gltf/draco_decoder.wasm` | `a680d927bed9cb864ddbd63521868891af2bfbe755092761b4837487618df8ac` |
| `basis/basis_transcoder.js` | `8478b5b6d6b74e7d3082b89f6417321d8d1dc0307f2b30d4484bb11b441696a1` |
| `basis/basis_transcoder.wasm` | `6cf17dc889352c42e9acf8897107978d127005fe3386c36a0e3845e27967630a` |

Both profiles package one static `local-decoder.worker-*.js`, separate lazy decoder JavaScript chunks, and the two byte-identical decoder WASMs. FrilLens adapts the version-matched Three.js loader interfaces to pass admitted buffer views to the Worker. The build replaces the Basis glue's dynamic synchronous bindings with static functions and limits each decoder's WASM heap growth to 96 MiB. The existing MV3 script CSP stays in force. The Worker opens only its own packaged WASM, processes one job at a time, and terminates on abort, completion or a 15-second deadline. There are no JavaScript-only decoder binaries or new runtime dependencies. [Three.js Draco distribution](https://github.com/mrdoob/three.js/tree/r187/examples/jsm/libs/draco) · [Three.js Basis distribution](https://github.com/mrdoob/three.js/tree/r187/examples/jsm/libs/basis)

Each compressed buffer view or texture is at most 5 MiB. Geometry must match its admitted accessor types, counts and bounds, within the existing model and thumbnail budgets. Basis transcodes to GPU-native compressed formats (`ASTC 4x4`, `BC7`, `ETC2`, `S3TC BC1/BC3`) when supported by the active WebGL context, uploading `THREE.CompressedTexture` with checked 4×4 block-aligned byte sizes and adaptive mip-level selection (`minLevel`), and falls back to checked RGBA8 (`DataTexture`) when GPU-compressed extensions are unavailable. Standalone inspection admits at most 2 million pixels in the decoded preview buffer and decodes only the chosen mip or downsampled preview. Models with Basis textures retain an aggregate 4 million thumbnail or 16 million detail texture pixel budget including Basis mip allocation, with `planModelRender` stepping down texture resolution before rejecting heavy workloads. Raster-only models retain the 4 million thumbnail pixel cap and admit up to 24 million source texture pixels for explicit detail rendering (4,096 pixels per axis, existing image-count and geometry caps unchanged). KTX2 arrays, cubemaps, 3D textures, unsupported color descriptors and other compression modes keep the format placeholder. Chrome E2E covers 192 × 112 thumbnails, WebGL rendering, mip selection, error cases, and independent SHA-256 checks of originals. GPU allocation byte counts remain logical estimates rather than exact driver VRAM measurements.

## Adaptive processing & HDR preview verification

On macOS arm64 (Node v26.12.1, Rust 1.100.1, `wasm-bindgen 0.2.130`), the adaptive processing architecture was verified with:

- **Unit & Rust regression suites**: `pnpm lint`, `pnpm typecheck`, `pnpm test` (62 test files / 397 tests, including `binary-source-policy.test.ts`, `native-download-policy.test.ts`, `adaptive-3d-rendering.test.ts`, and `hdr-and-texture-preview.test.ts`), `pnpm rust:fmt`, `pnpm rust:clippy`, `pnpm rust:test` (21 tests across `frillens-archive` and `frillens-binary`, including streaming PNG/JPEG/WebP/GIF/AVIF, incremental HDR RLE decoding, and KTX2 level-index validation).
- **Package & manifest verification**: `pnpm build`, `pnpm zip`, `pnpm verify:manifest` (Quick: 6,351,380 bytes unpacked / 2,204,025 bytes ZIP, 43 verified files) and `pnpm build:full`, `pnpm zip:full`, `pnpm verify:manifest:full` (Full: 6,534,683 bytes unpacked / 2,261,898 bytes ZIP, 52 verified files).
- **Real Chromium processing QA (`pnpm test:processing`)**: Passed (ABI v2, 17.9 ms WASM init, 44.1 ms cold / 15.8 ms warm worker, 4.5 ms 96 MiB GLB metadata, 7.3 ms 12 MiB GLB, 141.4 ms 31.5 MiB MP4, 262.0 ms 50 MiB MP4, 401.0 ms 100 MiB MP4 streaming, 2.5 ms cancellation with source abort, 64.5 ms 25.3 MiB ZIP verified with `unzip -t`, main page heap 8.13 MB before -> 5.11 MB after).
- **Real Chromium E2E (`pnpm test:e2e` and `pnpm test:e2e:full`)**: Both Quick and Full profiles passed (`3D viewer ready in 350.2 ms; 12857 nonempty pixels` across primary, `large-preview.glb`, and `meshopt-preview.glb`).

## Video Compatibility & Media Test Lab (`pnpm test:e2e:media-lab`)

Run after `pnpm zip && pnpm verify:manifest`:

```sh
pnpm test:e2e:video
pnpm test:e2e:media-lab
```

`scripts/verify-media-lab-chromium.mjs` launches the packaged Quick extension in Chromium against `scripts/media-test-lab.mjs` (local FFmpeg-synthesized media mapped via `--host-resolver-rules` to non-loopback test hosts so unmodified production URL policy runs unchanged) and writes `.output/media-lab-chromium-evidence.json`. It verifies:

- Native HTML5 progressive MP4, extensionless MP4, and WAV playback + discovery, video-only selective discovery, and repeated OFF/ON cycles.
- Packaged Side Panel streaming downloads verified with `ffprobe` and real `media-processing.worker` execution: generic `application/octet-stream` HLS, misleading `.mp4` HLS with `.jpg` MPEG-TS segments and harmless unknown tags, fMP4 HLS with `#EXT-X-MAP`, and dual-track DASH VOD.
- Ordinary Blob, unresolved MSE, and `MediaStream` detection with `MediaEvidence` rendered in UI (`Playback: MediaStream`, `Transport: Unknown`, `Streaming source unresolved`).
- Embedded same-origin/cross-origin frame diagnostics, child navigation, child removal, and Popup/Side Panel parity.
- Rejection & blocking: HTTP 403 exclusion, JSON/HTML served as `.mp4` rejected with zero downloads, encrypted HLS, proprietary protection-dependent manifests, failed child playlist (403), missing fMP4 `#EXT-X-MAP`, and expired child playlist (410).

## Per-format release acceptance

Use [FORMAT_QA.md](FORMAT_QA.md) for extension-level and cross-origin acceptance. Record exact-candidate evidence for each claimed capability; a recognized suffix alone is not a passing test.

### Large external GLB regression

With the active document enabled, inspect an explicitly observed cross-origin GLB (e.g. a Khronos gallery link to raw.githubusercontent.com) larger than the complete-buffer limit. Verify byte count, mesh/triangle counts and actual metadata coverage before attempting a geometry-only preview. If CORS does not expose a strong ETag and Content-Range, test bounded prefix fallback; a prefix is not full structural or payload validation. If geometry decoding exceeds its budget, retain inspected metadata and distinguish preview failure from source verification. Also verify no unauthorized host, credentialed request, redirects, full-body retry or original-download substitution. Test both Popup and Side Panel.

### Extensionless web font regression

Test Google Fonts font kit/subset URLs and a controlled page that declares extensionless font sources via @font-face. Confirm successful font Resource Timing evidence or an exact accessible font-face reference can admit a font candidate, without treating unrelated CSS URLs as fonts. Verify separate query-specific IDs, format signature and font structure validation, family grouping only after validated metadata, bounded visible-card reads, font scope OFF, and no new cross-origin frame access. Record actual observed font count versus distinct admitted URLs; the existing overall 200 asset limit remains, with up to 100 observed font candidates separately from model candidates.

### Sequential GLB validation without exposed Range headers

For a large cross-origin GLB (such as ABeautifulGame), allow credentialless CORS but do not expose ETag/Content-Range. Verify that prefix metadata is followed by sequential reads of the complete response, at most 1 MiB per bridge chunk, with temporary OPFS staging and bounded per-image checks in the bulk Worker. Verify exact header/response byte count, invalid/truncated or changed responses, unsupported dependencies, cancellation and cleanup, and independent original download. Structural coverage does not imply decoded geometry or a safe later URL response. If compact geometry exceeds render budgets, retain the structure result. Reopen details and verify cached metadata is reused without a second full transfer.

### Safe mode and model coverage

Safe mode includes Verified assets and Structural GLB/glTF assets that pass local thumbnail admission. The Structural badge records a limited inspection. Safe mode still requires Verified trust for individual exports, batch selection, ZIP and export handoff. Outside Safe mode, existing export checks and original-download consent apply.

Complete GLB inspection checks the Rust/WASM container layout, the glTF document and bounded accessor ranges, and scans supported embedded primitive POSITION and index values. Streamed GLB checks use operation-scoped staging. A Range or prefix result alone supplies metadata only. A streamed asset can enter Safe when the complete response is structurally checked and its derived local geometry passes render admission.

The Structural check does not cover every accessor value, every animation or skinning payload, all texture pixels, or decompression of every compressed stream. Local render checks can admit supported compressed resources with their existing budgets. Unavailable or unrecognized dependencies and unsupported required extensions retain their specific coverage status. See [the payload-validation follow-up](https://github.com/FrilLab/frillens/issues/209).

The static thumbnail lane can downsample admitted raster maps serially before GPU upload. It retains the existing 192×112 output and PNG cache limits. Models beyond the bounded decode path use the existing geometry fallback. Original GLB/glTF and texture bytes stay independent of thumbnail generation.

## Color palette

`tests/color-value.test.ts`, `color-palette.test.ts`, `color-collector.test.ts` and `color-palette-view.test.tsx` cover normalization, merging, export, the collector lifecycle and the shared view. The `color-palette` scenario in `pnpm test:e2e` drives Popup and Side Panel documents against two fixture pages:

- `/color-palette.html` renders a fixed list of colors in gradients, shadows, pseudo-elements, SVG, a shadow root and a same-origin frame, plus unused, hidden and definition-only colors that must not appear. The scenario compares the exact palette in both views after insertion, modification, removal, script-inserted rules, theme attribute and color-scheme changes, SPA navigation and OFF, and checks copied and exported text.
- `/color-palette-large.html` has 10,000+ elements. The scenario records `colorPaletteLargeDom` metrics, requires a 50-element update to cost less than half of the first pass, and fails if a page task reaches 200 ms.

Screenshots are saved as `color-palette-{popup,sidepanel}-{light,dark}.png`. Before release, also check clipboard copying and saving in the native Popup and docked Side Panel, and wide-gamut swatches on a P3 display.
