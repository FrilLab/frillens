# Real Chrome smoke test (#5)

## Reproducible fixture

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm verify:manifest
pnpm fixture
```

Load `.output/chrome-mv3` as an unpacked extension in Chrome Developer mode. Open DevTools before navigating to http://127.0.0.1:4178. Select FrilLens. All fixture assets are synthetic; the fixture server binds to loopback only.

## Acceptance checks (manual, not yet verified)

- Toolbar: pin FrilLens, click its icon, and confirm the localized usage-guide popup opens. Verify the inspector is separate: close/reopen DevTools after installation, select FrilLens in the toolbar or overflow menu, and confirm the panel loads. The popup must not call DevTools APIs or request permissions.

- Start, list, search and filter: PNG/JPEG/WebP/AVIF/GIF, external and inline SVG; check duplicate URL and query-redacted names. Preview and download, compare bytes against fixture. Check GIF animation and actual dimensions. Unsupported SVG must not export.
- DOM/CSS: srcset/currentSrc, video poster, multiple backgrounds and pseudo-element. Add dynamic image and rescan. Preserve log and navigate: inspection must stop and clear.
- Data and Blob: base64 GIF, percent-encoded SVG, existing same-document Blob GIF; read only selected Blob, revoke it and confirm failure. No HTTP replay. Check unknown MIME, oversize and active SVG rejection.
- Batch: select three supported assets, Prepare ZIP, Save ZIP. Verify filenames are flat/unique and bytes preserved, failures reported. Cancel, change selection, switch views or stop mid-preparation.
- Models: click Load model metadata after Start; select GLB/glTF; verify counts and texture link to recorded fixture.png. No rendering or external dependency fetch. Download original validated model only.
- Elements: select #sample in native Elements, return to FrilLens, select Element Inspector / Inspect selected. Check computed CSS, gradient, flex, matched declarations. Select the synthetic input and verify its value does not appear. Check SVG source, inaccessible stylesheet behavior, stop/navigation, keyboard, themes and three locales.
- Check no new manifest permissions, no remote requests or persistent storage, bounded memory/time, stale result cleanup. Record Chrome version, OS, exact commit, expected/actual per case and screenshots where appropriate.

## Current evidence

The prior PR #4 passed CI, not real Chrome. For this follow-up, local Chromium 144.0.7559.96 was present but launch attempts timed out; GitHub/npm DNS resolution was unavailable, so the actual WXT extension could not be installed or launched locally. This checklist and fixture are preparation, not browser test success. Keep #5 open until a real Chrome run is recorded.
