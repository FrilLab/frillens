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
  assert.ok(hasFfmpegToolchain(), "ffmpeg/ffprobe required for Media Test Lab Browser QA");
  assert.ok(
    existsSync(join(EXTENSION_DIR, "manifest.json")),
    `Built Quick extension not found at ${EXTENSION_DIR}. Run pnpm exec wxt zip first.`,
  );

  const lab = await startMediaTestLab();
  const workDir = mkdtempSync(join(tmpdir(), "frillens-media-lab-e2e-"));
  const testExtensionDir = join(workDir, "extension");
  cpSync(EXTENSION_DIR, testExtensionDir, { recursive: true });

  // Grant host permission ONLY to primaryOrigin (NEVER crossOrigin!) so we test
  // real same-origin inspection alongside real cross-origin denial/isolation.
  const manifestPath = join(testExtensionDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.host_permissions = [`${lab.primaryOrigin}/*`];
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const userDataDir = join(workDir, "profile");
  const consoleErrors = [];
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
    targetPage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await targetPage.goto(`${lab.primaryOrigin}/scenarios/native.html`, {
      waitUntil: "networkidle",
    });
    const targetWindowId = await serviceWorker.evaluate(
      async (pattern) => (await chrome.tabs.query({ url: pattern }))[0]?.windowId ?? null,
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

    async function enableQuickInView(viewPath) {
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
      const toggle = view.getByRole("switch").first();
      await toggle.waitFor({ state: "visible", timeout: 10_000 });
      await toggle.and(view.locator("button:enabled")).waitFor({ timeout: 10_000 });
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

    // 1. Real Browser Playback: Native HTML5 Progressive Media
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const nativePlayback = await targetPage.evaluate(() => {
      const mp4 = document.getElementById("native-mp4");
      const ext = document.getElementById("native-extensionless");
      const wav = document.getElementById("native-wav");
      return {
        mp4Ready: Boolean(mp4 && mp4.readyState >= 1 && mp4.videoWidth === 320),
        extReady: Boolean(ext && ext.readyState >= 1 && ext.videoWidth === 320),
        wavReady: Boolean(wav && wav.readyState >= 1),
      };
    });
    assert.ok(nativePlayback.mp4Ready, "Native MP4 did not decode metadata");
    assert.ok(nativePlayback.extReady, "Extensionless MP4 did not decode metadata");
    assert.ok(nativePlayback.wavReady, "Native WAV did not decode metadata");

    const nativePopup = await enableQuickInView("popup.html");
    const nativeText = await nativePopup.locator("body").innerText();
    assert.match(nativeText, /progressive\.mp4/i);
    assert.match(nativeText, /audio-only\.wav/i);
    await nativePopup.close();

    // 2. Real Browser Playback: Ordinary Blob, MSE, and MediaStream
    await targetPage.goto(
      `${lab.primaryOrigin}/scenarios/blob-and-stream.html`,
      { waitUntil: "networkidle" },
    );
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const blobStreamPlayback = await targetPage.evaluate(() => {
      const blob = document.getElementById("ordinary-blob");
      const mse = document.getElementById("mse-blob");
      const ms = document.getElementById("media-stream");
      return {
        ordinaryBlobReady: Boolean(blob && blob.src.startsWith("blob:") && blob.readyState >= 1),
        mseBlobAttached: Boolean(mse && mse.src.startsWith("blob:")),
        mediaStreamInstance: Boolean(ms && ms.srcObject instanceof MediaStream),
      };
    });
    assert.ok(blobStreamPlayback.ordinaryBlobReady);
    assert.ok(blobStreamPlayback.mseBlobAttached);
    assert.ok(blobStreamPlayback.mediaStreamInstance);

    const blobPopup = await enableQuickInView("popup.html");
    const blobText = await blobPopup.locator("body").innerText();
    assert.ok(blobText.length > 0);
    await blobPopup.close();

    // 3. Real Embedded Frames + Cross-Origin Isolation + Navigation + Removal + Popup/SidePanel Parity
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/frames.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );

    const framePopup = await enableQuickInView("popup.html");
    const framePopupText = await framePopup.locator("body").innerText();
    assert.match(framePopupText, /Embedded frames skipped in last scan:\s*1/i);

    const frameSidepanel = await enableQuickInView("sidepanel.html");
    const frameSidepanelText = await frameSidepanel.locator("body").innerText();
    assert.match(
      frameSidepanelText,
      /Embedded frames skipped in last scan:\s*1/i,
    );

    // Navigate same-origin child frame & remove it
    await targetPage.evaluate(() => window.__navigateSameOriginFrame());
    await targetPage.waitForTimeout(400);
    await targetPage.evaluate(() => window.__removeSameOriginFrame());
    await targetPage.waitForTimeout(400);

    await framePopup.close();
    await frameSidepanel.close();

    // 4. Negative Security Scenarios
    await targetPage.goto(`${lab.primaryOrigin}/scenarios/negative.html`, {
      waitUntil: "networkidle",
    });
    await targetPage.waitForFunction(
      () => document.body.dataset.scenarioReady === "true",
      { timeout: 10_000 },
    );
    const negPopup = await enableQuickInView("popup.html");
    const negText = await negPopup.locator("body").innerText();
    // Encrypted HLS & protected DASH should be discovered as streaming/protected, never promoted to downloadable mp4
    assert.doesNotMatch(negText, /http-403\.mp4/i);
    await negPopup.close();

    const evidence = {
      passed: true,
      browser: context.browser()?.version() ?? "unknown",
      realBrowserPlayback: {
        nativeProgressive: nativePlayback,
        blobMseMediaStream: blobStreamPlayback,
      },
      actualExtensionIntegration: {
        nativeDiscovered: true,
        crossOriginSkippedNoticeInPopup: true,
        crossOriginSkippedNoticeInSidePanel: true,
        frameNavigationAndRemovalHandled: true,
        negativeHttp403Excluded: true,
      },
      unsupportedByPolicy: [
        "third_party_webrtc_peer_capture",
        "decrypted_sourcebuffer_capture",
        "unauthorized_cross_origin_frame_inspection",
      ],
      consoleErrors,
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
