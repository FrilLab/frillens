import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import {
  ffprobeFile,
  hasFfmpegToolchain,
  startMediaTestLab,
} from "./media-test-lab.mjs";

const EXTENSION_DIR = resolve(".output/chrome-mv3");
const EVIDENCE_PATH = resolve(".output/media-lab-chromium-evidence.json");

async function main() {
  assert.ok(
    hasFfmpegToolchain(),
    "ffmpeg/ffprobe required for Media Test Lab Browser QA",
  );
  const releaseManifestPath = join(EXTENSION_DIR, "manifest.json");
  assert.ok(
    existsSync(releaseManifestPath),
    `Built Quick extension not found at ${EXTENSION_DIR}. Run pnpm exec wxt zip first.`,
  );

  // 0. Unmodified Release Package Check (before creating test-only copy)
  const releaseManifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
  const releaseHostPerms = releaseManifest.host_permissions ?? [];
  const releasePerms = releaseManifest.permissions ?? [];
  assert.equal(
    releaseHostPerms.length,
    0,
    "Unmodified release manifest must have zero required host_permissions",
  );
  assert.ok(
    !releasePerms.includes("webRequest"),
    "Unmodified release manifest must not include webRequest",
  );
  assert.ok(
    !releasePerms.includes("debugger"),
    "Unmodified release manifest must not include debugger",
  );

  const lab = await startMediaTestLab({
    primaryHost: "frillens-lab.test",
    crossOriginHost: "frillens-lab-cross.test",
  });
  const workDir = mkdtempSync(join(tmpdir(), "frillens-media-lab-e2e-"));
  const testExtensionDir = join(workDir, "extension");
  const downloadDir = join(workDir, "downloads");
  execFileSync("mkdir", ["-p", downloadDir]);
  cpSync(EXTENSION_DIR, testExtensionDir, { recursive: true });

  // TEST-ONLY MODIFIED MANIFEST: grant host permission ONLY to primaryOrigin
  // (NEVER crossOrigin) to exercise real same-origin inspection + real cross-origin denial.
  const testManifestPath = join(testExtensionDir, "manifest.json");
  const testManifest = JSON.parse(readFileSync(testManifestPath, "utf8"));
  testManifest.host_permissions = ["http://frillens-lab.test/*"];
  writeFileSync(testManifestPath, JSON.stringify(testManifest));

  const userDataDir = join(workDir, "profile");
  const extensionErrors = [];
  const workerUrls = [];
  let context;

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel: "chromium",
      args: [
        `--disable-extensions-except=${testExtensionDir}`,
        `--load-extension=${testExtensionDir}`,
        "--host-resolver-rules=MAP frillens-lab.test 127.0.0.1,MAP frillens-lab-cross.test 127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
      ],
      acceptDownloads: true,
      downloadsPath: downloadDir,
    });

    let serviceWorker = context.serviceWorkers()[0];
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent("serviceworker", {
        timeout: 15_000,
      });
    }
    const extensionId = new URL(serviceWorker.url()).host;

    const targetPage = context.pages()[0] ?? (await context.newPage());
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/native.html`, {
      waitUntil: "networkidle",
    });
    const targetWindowId = await serviceWorker.evaluate(
      async (pattern) =>
        (await chrome.tabs.query({ url: pattern }))[0]?.windowId ?? null,
      "http://frillens-lab.test/*",
    );
    assert.ok(targetWindowId !== null, "Target fixture window ID must exist");

    await context.addInitScript((winId) => {
      if (!location.href.startsWith("chrome-extension://")) return;
      Object.defineProperty(window, "showSaveFilePicker", {
        configurable: true,
        value: undefined,
      });
      if (globalThis.chrome?.tabs?.query) {
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (filter) => {
          if (!filter.currentWindow) return query(filter);
          const { currentWindow: _currentWindow, ...rest } = filter;
          return query({ ...rest, windowId: winId });
        };
      }
    }, targetWindowId);

    async function openQuickView(viewPath, { autoEnable = true } = {}) {
      const viewUrl = `chrome-extension://${extensionId}/${viewPath}`;
      const [view] = await Promise.all([
        context.waitForEvent("page"),
        serviceWorker.evaluate(
          (url) =>
            chrome.windows.create({
              url,
              type: "popup",
              width: 520,
              height: 820,
            }),
          viewUrl,
        ),
      ]);
      await view.waitForLoadState("domcontentloaded");
      view.on("worker", (w) => workerUrls.push(w.url()));
      view.on("pageerror", (err) => extensionErrors.push(err.message));
      const toggle = view.getByRole("switch").first();
      await toggle.waitFor({ state: "visible", timeout: 10_000 });
      await toggle
        .and(view.locator("button:enabled"))
        .waitFor({ timeout: 10_000 });
      if (autoEnable && (await toggle.getAttribute("aria-checked")) !== "true") {
        await toggle.click();
        await view
          .getByRole("switch", { checked: true })
          .first()
          .waitFor({ timeout: 10_000 });
      }
      await view.waitForTimeout(700);
      return view;
    }

    async function refreshQuickView(view) {
      const refreshBtn = view.getByRole("button", { name: /refresh/i }).first();
      await refreshBtn.waitFor({ state: "visible", timeout: 10_000 });
      await refreshBtn.click();
      await view.waitForTimeout(700);
    }

    async function waitForNewChromeDownload(view, seenIds, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const items = await serviceWorker.evaluate(() =>
          chrome.downloads.search({}),
        );
        const completed = items.find(
          (item) =>
            !seenIds.has(item.id) && item.state === "complete" && item.filename,
        );
        if (completed) {
          seenIds.add(completed.id);
          return completed;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const panelText = await view.locator("body").innerText().catch(() => "");
      throw new Error(
        `Timed out waiting for chrome.downloads completion.\nWorkers: ${JSON.stringify(workerUrls)}\nView:\n${panelText}`,
      );
    }

    const seenDownloadIds = new Set(
      (
        await serviceWorker.evaluate(() => chrome.downloads.search({}))
      ).map((d) => d.id),
    );

    // 1. Real Browser Playback & Extension Detection: Native HTML5 Progressive Media
    //    + Repeated OFF/ON + Tab Switch check
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const nativePlayback = await targetPage.evaluate(async () => {
      const mp4 = document.getElementById("native-mp4");
      const ext = document.getElementById("native-extensionless");
      const wav = document.getElementById("native-wav");
      try {
        await mp4.play();
        const deadline = Date.now() + 2000;
        while (mp4.currentTime === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
      } catch {}
      return {
        mp4DecodedPlayback: Boolean(
          mp4 &&
            mp4.readyState >= 2 &&
            mp4.videoWidth === 320 &&
            mp4.videoHeight === 240 &&
            mp4.duration > 1 &&
            mp4.currentTime > 0,
        ),
        extMetadataDecoded: Boolean(
          ext && ext.readyState >= 1 && ext.videoWidth === 320 && ext.duration > 1,
        ),
        wavMetadataDecoded: Boolean(
          wav && wav.readyState >= 1 && wav.duration > 0.5,
        ),
      };
    });
    assert.ok(nativePlayback.mp4DecodedPlayback);
    assert.ok(nativePlayback.extMetadataDecoded);
    assert.ok(nativePlayback.wavMetadataDecoded);

    const nativePopup = await openQuickView("popup.html");
    const nativeText = await nativePopup.locator("body").innerText();
    assert.match(nativeText, /progressive\.mp4/i);
    assert.match(nativeText, /extensionless-mp4/i);
    assert.match(nativeText, /audio-only\.wav/i);

    // Repeated Detection OFF -> Video-only selective discovery -> ON -> restore all categories
    const nativeSwitch = nativePopup.getByRole("switch").first();
    await nativeSwitch.click();
    await nativePopup
      .getByRole("switch", { checked: false })
      .first()
      .waitFor({ timeout: 10_000 });
    for (const label of ["Images / SVG", "Models / Textures", "Fonts"]) {
      const cb = nativePopup.getByLabel(label, { exact: true });
      if (await cb.isChecked()) await cb.uncheck();
    }
    await nativeSwitch.click();
    await nativePopup
      .getByRole("switch", { checked: true })
      .first()
      .waitFor({ timeout: 10_000 });
    await nativePopup.waitForTimeout(500);
    assert.match(
      await nativePopup.locator("body").innerText(),
      /progressive\.mp4/i,
    );
    // Restore all-category discovery
    await nativeSwitch.click();
    await nativePopup
      .getByRole("switch", { checked: false })
      .first()
      .waitFor({ timeout: 10_000 });
    for (const label of ["Images / SVG", "Models / Textures", "Fonts"]) {
      const cb = nativePopup.getByLabel(label, { exact: true });
      if (!(await cb.isChecked())) await cb.check();
    }
    await nativeSwitch.click();
    await nativePopup
      .getByRole("switch", { checked: true })
      .first()
      .waitFor({ timeout: 10_000 });
    await nativePopup.waitForTimeout(500);
    assert.match(
      await nativePopup.locator("body").innerText(),
      /progressive\.mp4/i,
    );
    await nativePopup.close();

    // 2. Real Packaged UI Adaptive Compatibility Downloads (Side Panel):
    //    - Generic-MIME HLS (application/octet-stream)
    //    - Misleading-filename HLS (.mp4 manifest + .jpg MPEG-TS segments + harmless unknown tag)
    //    - fMP4 HLS with valid EXT-X-MAP
    //    - DASH dual-track VOD
    const adaptiveStart = Date.now();
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/adaptive.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );

    const adaptiveSidePanel = await openQuickView("sidepanel.html");
    await targetPage.evaluate(() => window.__fetchAdaptiveManifests());
    await refreshQuickView(adaptiveSidePanel);
    const adaptiveDiscoveryMs = Date.now() - adaptiveStart;

    const videoFilter = adaptiveSidePanel.getByRole("button", {
      name: "Video",
      exact: true,
    });
    await videoFilter
      .and(adaptiveSidePanel.locator("button:enabled"))
      .waitFor({ timeout: 10_000 });
    await videoFilter.click();

    async function downloadCardAndProbe(cardRegex) {
      const card = adaptiveSidePanel
        .getByRole("button", { name: cardRegex })
        .first();
      await card.waitFor({ timeout: 15_000 });
      await card.click();
      const dlBtn = adaptiveSidePanel
        .getByRole("button", { name: "Download", exact: true })
        .and(adaptiveSidePanel.locator("button:enabled"))
        .first();
      await dlBtn.waitFor({ timeout: 15_000 });
      await dlBtn.click();
      const completed = await waitForNewChromeDownload(
        adaptiveSidePanel,
        seenDownloadIds,
      );
      const probe = ffprobeFile(completed.filename);
      await adaptiveSidePanel
        .getByRole("button", { name: "Close details", exact: true })
        .click();
      return probe;
    }

    const genericMimeHlsProbe = await downloadCardAndProbe(/generic-mime\.m3u8/i);
    assert.ok(genericMimeHlsProbe.formatName.includes("mp4"));
    assert.ok(genericMimeHlsProbe.streams.some((s) => s.codecType === "video"));
    assert.ok(genericMimeHlsProbe.streams.some((s) => s.codecType === "audio"));

    const misleadingExtHlsProbe = await downloadCardAndProbe(
      /playlist-as-video\.(hls|mp4)/i,
    );
    assert.ok(misleadingExtHlsProbe.formatName.includes("mp4"));
    assert.ok(
      misleadingExtHlsProbe.streams.some((s) => s.codecType === "video"),
    );
    assert.ok(
      misleadingExtHlsProbe.streams.some((s) => s.codecType === "audio"),
    );

    const fmp4HlsProbe = await downloadCardAndProbe(/index\.m3u8/i);
    assert.ok(fmp4HlsProbe.formatName.includes("mp4"));
    assert.ok(fmp4HlsProbe.streams.some((s) => s.codecType === "video"));
    assert.ok(fmp4HlsProbe.streams.some((s) => s.codecType === "audio"));

    const dashProbe = await downloadCardAndProbe(/manifest\.mpd/i);
    assert.ok(dashProbe.formatName.includes("mp4"));
    assert.ok(dashProbe.streams.some((s) => s.codecType === "video"));
    assert.ok(dashProbe.streams.some((s) => s.codecType === "audio"));

    await adaptiveSidePanel.close();

    // 3. Ordinary Blob, MSE attachment, and MediaStream (Media Evidence in UI!)
    await targetPage.goto(
      `${lab.primaryOrigin}/scenarios/blob-and-stream.html`,
      { waitUntil: "networkidle" },
    );
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const blobStreamPlayback = await targetPage.evaluate(async () => {
      const blob = document.getElementById("ordinary-blob");
      const mse = document.getElementById("mse-blob");
      const ms = document.getElementById("media-stream");
      try {
        await blob.play();
        const deadline = Date.now() + 2000;
        while (blob.currentTime === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
      } catch {}
      const stream = ms?.srcObject;
      return {
        ordinaryBlobDecodedPlayback: Boolean(
          blob &&
            blob.src.startsWith("blob:") &&
            blob.readyState >= 2 &&
            blob.videoWidth === 320 &&
            blob.videoHeight === 240 &&
            blob.currentTime > 0,
        ),
        mseAttachedOnly: Boolean(mse && mse.src.startsWith("blob:")),
        mseDecodedPlayback: false,
        mediaStreamActiveVideoTrack: Boolean(
          stream instanceof MediaStream &&
            stream.getVideoTracks().length === 1 &&
            ms.readyState >= 2,
        ),
      };
    });
    assert.ok(blobStreamPlayback.ordinaryBlobDecodedPlayback);
    assert.ok(blobStreamPlayback.mseAttachedOnly);
    assert.ok(blobStreamPlayback.mediaStreamActiveVideoTrack);

    const blobPopup = await openQuickView("popup.html");
    const blobText = await blobPopup.locator("body").innerText();
    assert.match(blobText, /Video/i);
    assert.match(blobText, /Selected:\s*0\/[2-9]/i);

    // Click through URL-less/blob video cards to verify MediaStream Media Evidence reaches UI
    const videoCards = blobPopup.getByRole("button", { name: /video-\d+/i });
    const cardCount = await videoCards.count();
    let mediaStreamEvidenceRendered = false;
    for (let i = 0; i < cardCount; i++) {
      await videoCards.nth(i).click();
      await blobPopup.waitForTimeout(400);
      const detailText = await blobPopup.locator("body").innerText();
      if (/Playback:\s*MediaStream/i.test(detailText)) {
        assert.match(detailText, /Transport:\s*Unknown/i);
        assert.match(detailText, /Streaming source unresolved/i);
        mediaStreamEvidenceRendered = true;
      }
      await blobPopup
        .getByRole("button", { name: "Close details", exact: true })
        .click();
    }
    assert.ok(
      mediaStreamEvidenceRendered,
      "MediaStream Media Evidence (Playback: MediaStream, Transport: Unknown) must render in Inspector UI",
    );
    await blobPopup.close();

    // 4. Embedded Frame Diagnostic Lifecycle: Same-Origin + Cross-Origin + Navigation + Removal + Parity
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/frames.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );

    const framePopup = await openQuickView("popup.html");
    const initialPopupText = await framePopup.locator("body").innerText();
    assert.match(initialPopupText, /Same-origin embedded frames inspected:\s*1/i);
    assert.match(initialPopupText, /Embedded frames skipped in last scan:\s*1/i);
    assert.match(initialPopupText, /progressive\.mp4/i);

    const frameSidepanel = await openQuickView("sidepanel.html");
    const sidepanelText = await frameSidepanel.locator("body").innerText();
    assert.match(sidepanelText, /Same-origin embedded frames inspected:\s*1/i);
    assert.match(sidepanelText, /Embedded frames skipped in last scan:\s*1/i);
    await frameSidepanel.close();

    await targetPage.evaluate(() => window.__navigateSameOriginFrame());
    await targetPage.waitForFunction(
      () =>
        Boolean(
          document
            .getElementById("same-origin-frame")
            ?.contentDocument?.getElementById("child-v2"),
        ),
      { timeout: 10_000 },
    );
    await refreshQuickView(framePopup);
    const afterNavText = await framePopup.locator("body").innerText();
    assert.match(afterNavText, /video-only\.mp4/i);
    assert.match(afterNavText, /Same-origin embedded frames inspected:\s*1/i);

    await targetPage.evaluate(() => window.__removeSameOriginFrame());
    await targetPage.waitForFunction(
      () => !document.getElementById("same-origin-frame"),
      { timeout: 5_000 },
    );
    await refreshQuickView(framePopup);
    const afterRemoveText = await framePopup.locator("body").innerText();
    assert.doesNotMatch(
      afterRemoveText,
      /Same-origin embedded frames inspected:/i,
    );
    assert.doesNotMatch(afterRemoveText, /video-only\.mp4/i);
    assert.match(afterRemoveText, /Embedded frames skipped in last scan:\s*1/i);
    await framePopup.close();

    // 5. Negative Authorization, Protection, Failed Child, Missing Init, and Expired Verification
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/negative.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const negPopup = await openQuickView("popup.html");
    await targetPage.evaluate(() => window.__fetchNegativeManifests());
    await refreshQuickView(negPopup);
    const negText = await negPopup.locator("body").innerText();
    assert.doesNotMatch(negText, /http-403\.mp4/i);

    async function assertNegativeCard(cardRegex, expectedMessageRegex) {
      const card = negPopup
        .locator("button, [role='button']")
        .filter({ hasText: cardRegex })
        .first();
      await card.waitFor({ timeout: 10_000 });
      await card.click();
      await negPopup.waitForTimeout(800);
      const detailText = await negPopup.locator("body").innerText();
      assert.doesNotMatch(
        detailText,
        /\bVerified\b/i,
        `Negative asset ${cardRegex} must never be marked Verified`,
      );
      if (expectedMessageRegex) {
        assert.match(
          detailText,
          expectedMessageRegex,
          `Negative asset ${cardRegex} did not show expected diagnostic ${expectedMessageRegex}.\nDetail:\n${detailText}`,
        );
      }
      const enabledDownloadBtns = await negPopup
        .getByRole("button", { name: "Download", exact: true })
        .and(negPopup.locator("button:enabled"))
        .count();
      assert.equal(
        enabledDownloadBtns,
        0,
        `Negative asset ${cardRegex} must not have an enabled Download button`,
      );
      await negPopup
        .getByRole("button", { name: "Close details", exact: true })
        .click();
    }

    async function assertRejectedProgressiveCard(cardRegex) {
      const card = negPopup
        .locator("button, [role='button']")
        .filter({ hasText: cardRegex })
        .first();
      await card.waitFor({ timeout: 10_000 });
      await card.click();
      await negPopup.waitForTimeout(400);
      const beforeIds = new Set(
        (await serviceWorker.evaluate(() => chrome.downloads.search({}))).map(
          (d) => d.id,
        ),
      );
      const dlBtn = negPopup
        .getByRole("button", { name: "Download", exact: true })
        .first();
      if (await dlBtn.isEnabled().catch(() => false)) {
        await dlBtn.click();
        await negPopup.waitForTimeout(800);
      }
      const afterIds = (
        await serviceWorker.evaluate(() => chrome.downloads.search({}))
      ).map((d) => d.id);
      const newIds = afterIds.filter((id) => !beforeIds.has(id));
      assert.equal(
        newIds.length,
        0,
        `Rejected progressive asset ${cardRegex} must never create a Chrome download`,
      );
      const detailText = await negPopup.locator("body").innerText();
      assert.doesNotMatch(
        detailText,
        /\bVerified\b/i,
        `Rejected progressive asset ${cardRegex} must never be marked Verified`,
      );
      const closeBtn = negPopup.getByRole("button", {
        name: "Close details",
        exact: true,
      });
      if (await closeBtn.isVisible().catch(() => false)) {
        const enabledDownloadBtns = await negPopup
          .getByRole("button", { name: "Download", exact: true })
          .and(negPopup.locator("button:enabled"))
          .count();
        assert.equal(
          enabledDownloadBtns,
          0,
          `Rejected progressive asset ${cardRegex} must disable Download after byte validation fails.\nDetail:\n${detailText}`,
        );
        await closeBtn.click();
      } else {
        // Safe mode evicted the invalid/rejected asset from view immediately.
        assert.doesNotMatch(
          detailText,
          cardRegex,
          `Evicted progressive asset ${cardRegex} must not remain visible in Safe mode`,
        );
      }
    }

    await assertRejectedProgressiveCard(/misleading\.mp4/i);
    await assertRejectedProgressiveCard(/html-as-video\.mp4/i);
    await assertNegativeCard(
      /proprietary-drm\.m3u8/i,
      /Protected or restricted media cannot be downloaded/i,
    );
    await assertNegativeCard(
      /failed-child-master\.m3u8/i,
      /Access to this media source was denied|Access denied/i,
    );
    await assertNegativeCard(
      /fmp4-no-init\.m3u8/i,
      /media data is invalid or incomplete|Manifest inspection incomplete/i,
    );
    await assertNegativeCard(
      /expired-master\.m3u8/i,
      /media URL has expired|Source expired/i,
    );
    await assertNegativeCard(
      /encrypted\.m3u8/i,
      /Protected or restricted media cannot be downloaded/i,
    );

    await negPopup.close();

    // Confirm production media-processing.worker was actually instantiated
    const videoWorkerInstantiated = workerUrls.some((u) =>
      u.includes("media-processing.worker"),
    );
    assert.ok(
      videoWorkerInstantiated,
      `Expected production media-processing.worker instantiation, saw: ${JSON.stringify(workerUrls)}`,
    );
    assert.equal(
      extensionErrors.length,
      0,
      `Extension pages emitted errors: ${extensionErrors.join("; ")}`,
    );

    const evidence = {
      passed: true,
      browser: context.browser()?.version() ?? "unknown",
      manifestMode: "test_only_loopback_host_permission",
      videoWorkerInstantiated,
      adaptiveDiscoveryMs,
      releasePackageCheck: {
        unmodifiedManifestVerified: true,
        hostPermissionsCount: releaseHostPerms.length,
        hasWebRequest: releasePerms.includes("webRequest"),
        hasDebugger: releasePerms.includes("debugger"),
      },
      browserPlaybackVerification: {
        nativeProgressive: nativePlayback,
        blobMseMediaStream: blobStreamPlayback,
      },
      streamingCompatibilityVerification: {
        genericMimeHls: genericMimeHlsProbe,
        misleadingExtJpgTsHls: misleadingExtHlsProbe,
        fmp4HlsWithInit: fmp4HlsProbe,
        dashDualTrack: dashProbe,
      },
      extensionDetectionVerification: {
        nativeMp4ExtensionlessAndWavDiscovered: true,
        videoOnlySelectiveDiscoveryVerified: true,
        repeatedOffOnVerified: true,
        blobAndMediaStreamEntriesDiscovered: true,
        mediaStreamEvidenceRenderedInUi: mediaStreamEvidenceRendered,
      },
      metadataDiagnosticVerification: {
        popupSameOriginFrameInspectedCount: 1,
        sidePanelSameOriginFrameInspectedCount: 1,
        popupSkippedCrossOriginFrameCount: 1,
        sidePanelSkippedCrossOriginFrameCount: 1,
        childNavigationUpdatedDiagnostics: true,
        childRemovalInvalidatedDiagnostics: true,
      },
      authorizationAndRejectionVerification: {
        crossOriginUnapprovedFrameSkipped: true,
        http403Excluded: true,
        misleadingJsonMp4Rejected: true,
        htmlAsVideoMp4Rejected: true,
        proprietaryDrmManifestBlocked: true,
        failedChildPlaylistDisabledDownload: true,
        missingInitFmp4DisabledDownload: true,
        expiredChildPlaylistDisabledDownload: true,
        encryptedHlsBlocked: true,
      },
      extensionErrors,
    };

    writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
    process.stdout.write(
      `PACKAGED CHROMIUM MEDIA LAB E2E PASSED: ${JSON.stringify(evidence, null, 2)}\n`,
    );
  } finally {
    await context?.close().catch(() => {});
    await lab.close().catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
