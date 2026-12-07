import assert from "node:assert/strict";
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
import { hasFfmpegToolchain, startMediaTestLab } from "./media-test-lab.mjs";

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

  const lab = await startMediaTestLab();
  const workDir = mkdtempSync(join(tmpdir(), "frillens-media-lab-e2e-"));
  const testExtensionDir = join(workDir, "extension");
  cpSync(EXTENSION_DIR, testExtensionDir, { recursive: true });

  // TEST-ONLY MODIFIED MANIFEST: grant host permission ONLY to primaryOrigin
  // (NEVER crossOrigin) to exercise real same-origin inspection + real cross-origin denial.
  const testManifestPath = join(testExtensionDir, "manifest.json");
  const testManifest = JSON.parse(readFileSync(testManifestPath, "utf8"));
  testManifest.host_permissions = [`${lab.primaryOrigin}/*`];
  writeFileSync(testManifestPath, JSON.stringify(testManifest));

  const userDataDir = join(workDir, "profile");
  const extensionErrors = [];
  let context;

  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        `--disable-extensions-except=${testExtensionDir}`,
        `--load-extension=${testExtensionDir}`,
        "--no-first-run",
        "--no-default-browser-check",
      ],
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
      `${lab.primaryOrigin}/*`,
    );
    assert.ok(targetWindowId !== null, "Target fixture window ID must exist");

    await context.addInitScript((winId) => {
      if (!location.href.startsWith("chrome-extension://")) return;
      if (globalThis.chrome?.tabs?.query) {
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (filter) => {
          if (!filter.currentWindow) return query(filter);
          const { currentWindow: _currentWindow, ...rest } = filter;
          return query({ ...rest, windowId: winId });
        };
      }
    }, targetWindowId);

    async function openQuickView(viewPath) {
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
      view.on("pageerror", (err) => extensionErrors.push(err.message));
      const toggle = view.getByRole("switch").first();
      await toggle.waitFor({ state: "visible", timeout: 10_000 });
      await toggle
        .and(view.locator("button:enabled"))
        .waitFor({ timeout: 10_000 });
      if ((await toggle.getAttribute("aria-checked")) !== "true") {
        await toggle.click();
      }
      await view
        .getByRole("switch", { checked: true })
        .first()
        .waitFor({ timeout: 10_000 });
      await view.waitForTimeout(700);
      return view;
    }

    async function refreshQuickView(view) {
      const refreshBtn = view.getByRole("button", { name: /refresh/i }).first();
      await refreshBtn.waitFor({ state: "visible", timeout: 10_000 });
      await refreshBtn.click();
      await view.waitForTimeout(700);
    }

    // 1. Real Browser Playback & Extension Detection: Native HTML5 Progressive Media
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
        await new Promise((r) => setTimeout(r, 150));
      } catch {
        // Autoplay may be muted-allowed; check currentTime & readyState
      }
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
        wavMetadataDecoded: Boolean(wav && wav.readyState >= 1 && wav.duration > 0.5),
      };
    });
    assert.ok(nativePlayback.mp4DecodedPlayback, "Native MP4 must advance decoded playback");
    assert.ok(nativePlayback.extMetadataDecoded, "Extensionless MP4 must decode metadata");
    assert.ok(nativePlayback.wavMetadataDecoded, "Native WAV must decode metadata");

    const nativePopup = await openQuickView("popup.html");
    const nativeText = await nativePopup.locator("body").innerText();
    assert.match(nativeText, /progressive\.mp4/i);
    assert.match(nativeText, /extensionless-mp4/i);
    assert.match(nativeText, /audio-only\.wav/i);
    await nativePopup.close();

    // 2. Real Browser Playback & Extension Detection: Ordinary Blob, MSE attachment, MediaStream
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
        await new Promise((r) => setTimeout(r, 150));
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
        // Explicitly distinguish MSE MediaSource attachment from decoded MSE playback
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
    // Concrete detection assertion: must discover the video/blob/stream entries
    assert.match(blobText, /Video/i);
    assert.match(blobText, /Selected:\s*0\/[2-9]/i);
    await blobPopup.close();

    // 3. Embedded Frame Diagnostic Lifecycle: Same-Origin + Cross-Origin + Navigation + Removal + Parity
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/frames.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );

    const framePopup = await openQuickView("popup.html");
    const initialPopupText = await framePopup.locator("body").innerText();
    assert.match(
      initialPopupText,
      /Same-origin embedded frames inspected:\s*1/i,
      "Popup must display same-origin embedded frame diagnostic count",
    );
    assert.match(
      initialPopupText,
      /Embedded frames skipped in last scan:\s*1/i,
      "Popup must display skipped cross-origin frame count",
    );
    assert.match(initialPopupText, /progressive\.mp4/i);

    // Side Panel parity check
    const frameSidepanel = await openQuickView("sidepanel.html");
    const sidepanelText = await frameSidepanel.locator("body").innerText();
    assert.match(
      sidepanelText,
      /Same-origin embedded frames inspected:\s*1/i,
      "Side Panel must match Popup same-origin frame diagnostic count",
    );
    assert.match(
      sidepanelText,
      /Embedded frames skipped in last scan:\s*1/i,
      "Side Panel must match Popup skipped cross-origin frame count",
    );
    await frameSidepanel.close();

    // State transition A: Same-origin child frame navigates to child-video-v2.html (video-only.mp4)
    await targetPage.evaluate(() => window.__navigateSameOriginFrame());
    await targetPage.waitForFunction(() => {
      const f = document.getElementById("same-origin-frame");
      return Boolean(f?.contentDocument?.getElementById("child-v2"));
    }, { timeout: 10_000 });
    await refreshQuickView(framePopup);
    const afterNavText = await framePopup.locator("body").innerText();
    assert.match(
      afterNavText,
      /video-only\.mp4/i,
      "After same-origin child navigation, new child media must be discovered",
    );
    assert.match(
      afterNavText,
      /Same-origin embedded frames inspected:\s*1/i,
      "Same-origin frame count must stay 1 after in-place child navigation",
    );

    // State transition B: Same-origin child frame is removed from DOM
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
      "After same-origin child removal, inspected child frame diagnostic must be cleared",
    );
    assert.doesNotMatch(
      afterRemoveText,
      /video-only\.mp4/i,
      "After same-origin child removal, stale child media must be invalidated",
    );
    assert.match(
      afterRemoveText,
      /Embedded frames skipped in last scan:\s*1/i,
      "Cross-origin skipped frame count must remain accurate",
    );
    await framePopup.close();

    // 4. Negative Authorization & Rejection Verification
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/negative.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const negPopup = await openQuickView("popup.html");
    const negText = await negPopup.locator("body").innerText();
    assert.doesNotMatch(negText, /http-403\.mp4/i);
    // misleading.mp4 is a DOM <video> reference (never fetched during discovery);
    // clicking it must fail validation and never mark it Verified.
    const misleadingCard = negPopup
      .locator("button, [role='button']")
      .filter({ hasText: /misleading\.mp4/i })
      .first();
    await misleadingCard.click();
    await negPopup.waitForTimeout(700);
    const misleadingDetailText = await negPopup.locator("body").innerText();
    assert.doesNotMatch(
      misleadingDetailText,
      /\bVerified\b/i,
      "Misleading .mp4 serving JSON must never be marked Verified",
    );
    await negPopup.close();

    assert.equal(
      extensionErrors.length,
      0,
      `Extension pages emitted errors: ${extensionErrors.join("; ")}`,
    );

    const evidence = {
      passed: true,
      browser: context.browser()?.version() ?? "unknown",
      manifestMode: "test_only_loopback_host_permission",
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
      extensionDetectionVerification: {
        nativeMp4ExtensionlessAndWavDiscovered: true,
        blobAndMediaStreamEntriesDiscovered: true,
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
        misleadingJsonMp4Excluded: true,
      },
      notTestedOrUnsupported: {
        hlsJsThirdPartyPlayer: "NOT_TESTED",
        dashJsThirdPartyPlayer: "NOT_TESTED",
        shakaThirdPartyPlayer: "NOT_TESTED",
        videoJsThirdPartyPlayer: "NOT_TESTED",
        p2pMediaLoaderRealWebRtc: "UNSUPPORTED_BY_POLICY",
        decryptedSourceBufferCapture: "UNSUPPORTED_BY_POLICY",
        unauthorizedCrossOriginFrameInspection: "UNSUPPORTED_BY_POLICY",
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
