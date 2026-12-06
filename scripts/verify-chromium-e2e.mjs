import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { buildProfile } from "../config/build-profile.ts";
import { startFixtureServers } from "./asset-fixture.mjs";
import { verifyNativeQuickViews } from "./verify-quick-native.mjs";
import { createFixtureAssets, createSequenceArchiveFixture, createSequenceFixture, makeLargeFixtureGlb, makeMeshoptFixtureGlb } from "./fixtures/assets.mjs";

const profile = buildProfile(process.argv[2]);
const full = profile.name === "full";
const EXTENSION_DIR = resolve(profile.outDir, "chrome-mv3");
const EVIDENCE_PATH = resolve(profile.outDir, "chromium-evidence.json");
const ARTIFACT_DIR = resolve(profile.outDir, "e2e-artifacts");
mkdirSync(ARTIFACT_DIR, { recursive: true });

function sha256Bytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Some Chromium versions report the Blob URL basename when Playwright owns
// the final path. Inspect the actual Chrome API request and the resulting bytes.
async function assertDownloadName(view, download, name) {
  if (download.suggestedFilename() === name) return;
  const requested = await view.evaluate(() => window.__frillensDownloadNames.at(-1));
  assert.equal(requested, name);
}

// Exercise actual mesh visibility rather than only the control's label.
async function verifyMeshVisibility(view) {
  const summary = view.locator("summary").filter({ hasText: "Scene meshes" });
  await summary.getByText("2/2 visible", { exact: true }).waitFor();
  const list = view.getByRole("list", { name: "Meshes", exact: true });
  assert.equal(await list.isVisible(), false);
  await summary.click();
  const toggles = list.getByRole("button", { name: /^Mesh \d+ visibility:/ });
  assert.equal(await toggles.count(), 2);
  const first = toggles.nth(0);
  const second = toggles.nth(1);
  assert.equal(await first.getAttribute("aria-pressed"), "true");
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  await first.click();
  await summary.getByText("1/2 visible", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  await list.getByRole("button", { name: /^Select mesh 2:/ }).click();
  assert.equal(await second.getAttribute("aria-pressed"), "true", "Selecting materials does not toggle visibility");
  await summary.click();
  assert.equal(await list.isVisible(), false);
  await summary.getByText("1/2 visible", { exact: true }).waitFor();
  await summary.click();
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  const showAll = view.getByRole("button", { name: "Show all", exact: true });
  const hideAll = view.getByRole("button", { name: "Hide all", exact: true });
  await hideAll.click();
  await summary.getByText("0/2 visible", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  assert.equal(await second.getAttribute("aria-pressed"), "false");
  assert.equal(await hideAll.isDisabled(), true);

  const canvas = view.getByRole("region", { name: "3D view", exact: true }).locator("canvas");
  async function countPixels() {
    await canvas.scrollIntoViewIfNeeded();
    // Allow the existing IntersectionObserver to resume the render lane.
    await canvas.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return view.getByRole("button", { name: "Fit view", exact: true }).evaluate((node) => new Promise((resolve) => {
      node.click();
      requestAnimationFrame(() => {
        const canvas = node.closest(".space-y-2").querySelector("canvas");
        const gl = canvas.getContext("webgl2");
        const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
        gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        resolve(pixels.filter((value, i) => i % 4 === 3 && value > 0).length);
      });
    }));
  }
  assert.equal(await countPixels(), 0, "Hide all clears rendered mesh pixels");
  await showAll.click();
  await summary.getByText("2/2 visible", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("aria-pressed"), "true");
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  assert.equal(await showAll.isDisabled(), true);
  assert.ok(await countPixels() > 100, "Show all restores rendered mesh pixels");
  await summary.click();
}

async function verifyDirectBrowserFixtures(browser, primaryOrigin, manifest) {
  let trapHits = 0;
  const trapServer = createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end();
  });
  await new Promise((r) => trapServer.listen(0, "127.0.0.1", r));
  const trapPort = trapServer.address().port;

  const page = await browser.newPage();
  const unexpectedErrors = [];
  page.on("pageerror", (err) => unexpectedErrors.push(err.message));

  await page.goto(`${primaryOrigin}/`);
  await page.waitForTimeout(400);

  // Verify all positive raster and SVG fixtures render non-empty pixels in Chromium
  const decodeChecks = await page.evaluate(async (positiveNames) => {
    const out = [];
    for (const name of positiveNames) {
      const img = new Image();
      img.src = `/${name}`;
      try {
        await img.decode();
        const c = document.createElement("canvas");
        const w = Math.max(1, Math.min(64, img.naturalWidth));
        const h = Math.max(1, Math.min(64, img.naturalHeight));
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        let nonZero = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] > 0) nonZero += 1;
        }
        out.push({ name, ok: nonZero > 0, w: img.naturalWidth, h: img.naturalHeight, nonZero });
      } catch (e) {
        out.push({ name, ok: false, error: String(e) });
      }
    }
    return out;
  }, manifest.expected.positiveImages);

  for (const item of decodeChecks) {
    assert.ok(item.ok, `Positive fixture failed Chromium decode: ${JSON.stringify(item)}`);
  }

  // Verify native animated tracks and composited pixel output.
  const animatedChecks = await page.evaluate(async () => {
    const targets = [
      ["/animated.apng", "image/png"],
      ["/animated.webp", "image/webp"],
      ["/fixture.gif", "image/gif"],
      ["/animated.avif", "image/avif"],
    ];
    const results = [];
    for (const [url, type] of targets) {
      const buf = await (await fetch(url)).arrayBuffer();
      if (!await ImageDecoder.isTypeSupported(type)) {
        results.push({ url, supported: false });
        continue;
      }
      const dec = new ImageDecoder({ data: buf, type, preferAnimation: true });
      await dec.tracks.ready;
      const track = dec.tracks.selectedTrack;
      if (!track?.animated) {
        results.push({ url, supported: false });
        dec.close();
        continue;
      }
      const f0 = await dec.decode({ frameIndex: 0 });
      const f1 = track.frameCount > 1 ? await dec.decode({ frameIndex: track.frameCount - 1 }) : null;
      const sample = (vf) => {
        const c = document.createElement("canvas");
        c.width = 4;
        c.height = 4;
        c.getContext("2d").drawImage(vf.image, 0, 0, 4, 4);
        const px = Array.from(c.getContext("2d").getImageData(0, 0, 1, 1).data);
        vf.image.close();
        return px;
      };
      results.push({
        url,
        supported: true,
        durationUs: f0.image.duration,
        animated: track.animated,
        frameCount: track.frameCount,
        p0: sample(f0),
        p1: f1 ? sample(f1) : null,
      });
      dec.close();
    }
    return results;
  });
  for (const item of animatedChecks) {
    if (!item.supported && item.url === "/animated.avif") continue;
    assert.equal(item.animated, true, `${item.url} not detected as animated`);
    assert.equal(item.frameCount, item.url === "/animated.avif" ? 4 : 2);
    assert.ok(item.durationUs > 0, `${item.url} frame timing unavailable`);
    assert.notDeepEqual(item.p0, item.p1, `${item.url} frames identical`);
  }

  // Verify WebGL1 / WebGL2 / WebGPU checks on /graphics.html
  await page.goto(`${primaryOrigin}/graphics.html`);
  const gfx = await page.evaluate(() => window.__runGraphicsChecks());
  assert.equal(gfx.webgl1?.ok, true, `WebGL1 failed: ${JSON.stringify(gfx.webgl1)}`);
  assert.equal(gfx.webgl1?.draws, 1);
  assert.ok(gfx.webgl1?.center[3] > 0, "WebGL1 center pixel is transparent");
  assert.equal(gfx.webgl2?.ok, true, `WebGL2 failed: ${JSON.stringify(gfx.webgl2)}`);
  assert.ok(gfx.webgl2?.center[3] > 0, "WebGL2 center pixel is transparent");
  assert.ok(
    typeof gfx.webgpu?.supported === "boolean",
    "WebGPU feature detection must report explicit boolean",
  );

  // Adversarial SVG isolation inside <img>
  const xssResult = await page.evaluate(async (port) => {
    window.__xssTriggered = false;
    const malicious = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" onload="window.__xssTriggered=true"><script>window.__xssTriggered=true</script><image href="http://127.0.0.1:${port}/trap.png"/><rect width="32" height="32" fill="#1186ce"/></svg>`;
    const url = URL.createObjectURL(new Blob([malicious], { type: "image/svg+xml" }));
    const img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    return { xss: window.__xssTriggered, w: img.naturalWidth, h: img.naturalHeight };
  }, trapPort);
  await page.waitForTimeout(150);
  assert.equal(xssResult.xss, false, "Malicious SVG script executed in <img>");
  assert.equal(trapHits, 0, "Malicious SVG leaked external request");

  await page.close();
  trapServer.close();
  assert.equal(unexpectedErrors.length, 0, `Unexpected page errors: ${unexpectedErrors.join("; ")}`);

  return { decodeChecks, animatedChecks, gfx };
}

async function verifyExtensionRuntime(primaryOrigin, manifest) {
  const userDataDir = mkdtempSync(resolve(tmpdir(), "frillens-e2e-"));
  mkdirSync(resolve(userDataDir, "Default"));
  writeFileSync(resolve(userDataDir, "Default/Preferences"), JSON.stringify({
    devtools: { preferences: { currentDockState: JSON.stringify("undocked") } },
  }));
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--auto-open-devtools-for-tabs",
      "--window-size=1440,960",
      "--remote-debugging-port=9241",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  try {
    const version = context.browser()?.version() ?? "unknown";
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(`${primaryOrigin}/`);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(1000);

    // Chromium exposes the native DevTools frontend as an "other" CDP target on Linux.
    process.env.PW_CHROMIUM_ATTACH_TO_OTHER = "1";
    const cdp = await chromium.connectOverCDP("http://127.0.0.1:9241");
    try {
      const cdpCtx = cdp.contexts()[0];
      const isDevTools = (candidate) => candidate.url().startsWith("devtools://");
      const isFrilLens = (frame) => frame.url().endsWith("/panel.html");
      const startupDiagnostics = [];
      const note = (message) => {
        if (startupDiagnostics.at(-1) !== message) startupDiagnostics.push(message);
        if (startupDiagnostics.length > 40) startupDiagnostics.shift();
      };
      const deadline = performance.now() + 60_000;
      const expectedUrl = page.url();
      let dtPage;
      let panelFrame;
      let requestedTarget = false;
      const retryAt = performance.now() + 5_000;

      // Multiple native frontends can exist (including the initial about:blank
      // target). Do not assume the first one belongs to the fixture page.
      while (!panelFrame && performance.now() < deadline) {
        for (const candidate of cdpCtx.pages().filter(isDevTools)) {
          try {
            const found = await candidate.evaluate(async () => {
              const legacy = await import("./ui/legacy/legacy.js");
              const view = legacy.InspectorView.InspectorView.instance();
              const tabs = view.tabbedPane.tabIds();
              const id = tabs.find((item) => item.includes("FrilLens"));
              if (id) await view.showPanel(id);
              return { found: Boolean(id), tabs };
            });
            if (!found.found) {
              note("FrilLens not registered; tabs: " + found.tabs.join(", "));
              continue;
            }
            for (const frame of candidate.frames().filter(isFrilLens)) {
              const inspectedUrl = await frame.evaluate(() => new Promise((resolve) => {
                const timer = setTimeout(() => resolve(null), 2000);
                chrome.devtools.inspectedWindow.eval("location.href", (url, error) => {
                  clearTimeout(timer);
                  resolve(error?.isException || error?.isError ? null : url);
                });
              }));
              if (inspectedUrl !== expectedUrl) {
                note("Panel belongs to a different inspected page: " + String(inspectedUrl));
                continue;
              }
              dtPage = candidate;
              panelFrame = frame;
              break;
            }
          } catch (error) {
            note(String(error).slice(0, 1000));
          }
          if (panelFrame) break;
        }
        if (panelFrame) break;
        if (!requestedTarget && performance.now() >= retryAt) {
          requestedTarget = true;
          const inspectedSession = await context.newCDPSession(page);
          const browserSession = await cdp.newBrowserCDPSession();
          try {
            const { targetInfo } = await inspectedSession.send("Target.getTargetInfo");
            await browserSession.send("Target.openDevTools", { targetId: targetInfo.targetId });
          } catch (error) {
            note("Target.openDevTools: " + String(error).slice(0, 1000));
          } finally {
            await inspectedSession.detach();
            await browserSession.detach();
          }
        }
        await delay(250);
      }
      if (!dtPage || !panelFrame) {
        const diagnostics = {
          version,
          expectedUrl,
          pages: cdpCtx.pages().map((candidate) => ({
            url: candidate.url(),
            frames: candidate.frames().map((frame) => frame.url()),
          })),
          observations: startupDiagnostics,
        };
        writeFileSync(resolve(ARTIFACT_DIR, "devtools-startup.json"), JSON.stringify(diagnostics, null, 2));
        console.error("DevTools startup diagnostics:", JSON.stringify(diagnostics));
        assert.fail("Chromium DevTools did not initialize the FrilLens panel for the fixture page");
      }
      const dtErrors = [];
      dtPage.on("pageerror", (err) => dtErrors.push(err.message));
      const extId = new URL(panelFrame.url()).host;

      // Reload page with DevTools open to capture HAR entries
      await page.reload({ waitUntil: "networkidle" });
      await dtPage.waitForTimeout(600);

      // 1. Asset Explorer: Start, verify original byte integrity on fixture.png & wood.svg, ZIP, Stop
      await panelFrame.getByRole("switch", { name: /detection/i, checked: false }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(1200);

      await panelFrame.locator('button:has-text("fixture.png")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(500);
      const downloadBtn = panelFrame.getByRole("button", { name: /^Download$/i }).last();
      assert.equal(await downloadBtn.isDisabled(), false, "fixture.png Download should be enabled");

      const [pngDownload] = await Promise.all([
        dtPage.waitForEvent("download"),
        downloadBtn.evaluate((el) => el.click()),
      ]);
      assert.equal(pngDownload.suggestedFilename(), "fixture.png");
      const pngBytes = readFileSync(await pngDownload.path());
      assert.equal(
        sha256Bytes(pngBytes),
        manifest.hashes["fixture.png"],
        "Downloaded fixture.png SHA-256 mismatch!",
      );

      // Check SVG filter + wood.svg original bytes
      await panelFrame.getByRole("button", { name: /^SVG$/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(400);
      await panelFrame.locator('button:has-text("wood.svg")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(500);
      const [woodDownload] = await Promise.all([
        dtPage.waitForEvent("download"),
        downloadBtn.evaluate((el) => el.click()),
      ]);
      assert.equal(woodDownload.suggestedFilename(), "wood.svg");
      const woodText = readFileSync(await woodDownload.path(), "utf8");
      const expectedWood = await (await fetch(`${primaryOrigin}/wood.svg`)).text();
      assert.equal(woodText, expectedWood, "wood.svg original bytes modified");

      // 1b. Click #models on fixture page to load glTF + external .bin + nested texture + GLB + KTX2 + HDR
      await panelFrame.getByRole("button", { name: /^All$/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);
      await page.click("#models");
      await dtPage.waitForTimeout(1000);

      // Inspect fixture.gltf and download offline multi-file model package ZIP
      await panelFrame.locator('button:has-text("fixture.gltf")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(700);
      const gltfPanelText = await panelFrame.locator("section").textContent();
      assert.ok(
        gltfPanelText?.includes("Structural"),
        `Expected Structural validation on complete fixture.gltf, got: ${gltfPanelText}`,
      );
      await panelFrame.getByRole("button", { name: "3D view", exact: true }).evaluate((el) => el.click());
      const externalCanvas = panelFrame.getByRole("region", { name: "3D view" }).locator("canvas");
      await externalCanvas.waitFor();
      await panelFrame.getByRole("button", { name: "Fit view" }).waitFor();
      const pkgBtn = panelFrame.getByRole("button", { name: /Download package \(ZIP\)/i });
      assert.equal(await pkgBtn.isDisabled(), false, "Complete fixture.gltf should enable package ZIP");
      const [pkgDownload] = await Promise.all([
        dtPage.waitForEvent("download"),
        pkgBtn.evaluate((el) => el.click()),
      ]);
      const pkgBytes = readFileSync(await pkgDownload.path());
      const pkgDv = new DataView(pkgBytes.buffer, pkgBytes.byteOffset, pkgBytes.byteLength);
      assert.equal(pkgDv.getUint32(0, true), 0x04034b50, "Model package is not a valid ZIP");
      const pkgText = pkgBytes.toString("latin1");
      assert.ok(
        pkgText.includes("fixture.bin") && pkgText.includes("textures/albedo.png"),
        "Model package ZIP missing fixture.bin or textures/albedo.png",
      );

      // Inspect fixture.glb for embedded texture extraction
      await panelFrame.locator('button:has-text("fixture.glb")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(500);
      const glbPanelText = await panelFrame.locator("section").textContent();
      assert.ok(
        glbPanelText?.includes("Embedded textures") && glbPanelText?.includes("embedded-albedo.png"),
        `Expected extracted embedded texture on fixture.glb, got: ${glbPanelText}`,
      );

      const open3d = panelFrame.getByRole("button", { name: "3D view", exact: true });
      const start3d = performance.now();
      await open3d.evaluate((el) => el.click());
      const modelCanvas = panelFrame.getByRole("region", { name: "3D view" }).locator("canvas");
      await modelCanvas.waitFor({ timeout: 15000 });
      await modelCanvas.scrollIntoViewIfNeeded();
      await dtPage.waitForTimeout(200);
      const viewerMs = performance.now() - start3d;
      assert.match(await modelCanvas.evaluate((canvas) => {
        const gl = canvas.getContext("webgl2");
        return gl?.getParameter(gl.VERSION);
      }), /WebGL 2/);
      const renderedPixels = await modelCanvas.evaluate((canvas) => new Promise((resolve) => {
        const section = canvas.closest("section");
        const grid = [...section.parentElement.parentElement.querySelectorAll("button")].find((el) => el.textContent === "Fit view");
        grid.click();
        requestAnimationFrame(() => {
          const gl = canvas.getContext("webgl2");
          const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          resolve(pixels.filter((value, index) => index % 4 === 3 && value > 0).length);
        });
      }));
      await modelCanvas.screenshot({ path: resolve(ARTIFACT_DIR, "model-viewer.png") });
      assert.ok(renderedPixels > 100, `The GLB viewer must render nonempty pixels (observed ${renderedPixels})`);
      const timeline = panelFrame.getByRole("slider", { name: "Animation timeline" });
      await panelFrame.getByRole("button", { name: "Play", exact: true }).evaluate((el) => el.click());
      await panelFrame.getByRole("button", { name: "Pause", exact: true }).waitFor();
      await dtPage.waitForTimeout(250);
      assert.ok(Number(await timeline.inputValue()) > 0);
      await panelFrame.getByRole("button", { name: "Pause", exact: true }).evaluate((el) => el.click());
      await timeline.fill("0.8");
      assert.equal(Number(await timeline.inputValue()), 0.8);
      const wireframe = panelFrame.getByRole("button", { name: "Wireframe" });
      await wireframe.evaluate((el) => el.click());
      assert.equal(await wireframe.getAttribute("aria-pressed"), "true");
      await verifyMeshVisibility(panelFrame);
      await modelCanvas.evaluate((canvas) => {
        const extension = canvas.getContext("webgl2").getExtension("WEBGL_lose_context");
        extension.loseContext();
      });
      await panelFrame.getByText("The WebGL context was lost. Reopen the 3D view to retry.", { exact: true }).waitFor();
      assert.equal(await modelCanvas.count(), 0);
      console.log(`3D viewer ready in ${viewerMs.toFixed(1)} ms; ${renderedPixels} nonempty pixels.`);
      await panelFrame.getByRole("button", { name: "Inspect", exact: true }).first().evaluate((el) => el.click());
      const embeddedCanvas = panelFrame.getByRole("region", { name: "Inspector" }).locator("canvas");
      await embeddedCanvas.waitFor();
      await panelFrame.getByRole("combobox", { name: "Channel" }).selectOption("red");
      assert.ok(await embeddedCanvas.evaluate((canvas) => {
        const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
        let nonzero = false;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] !== pixels[i + 1] || pixels[i] !== pixels[i + 2]) return false;
          nonzero ||= pixels[i] > 0;
        }
        return nonzero;
      }), "The embedded red channel must render as grayscale");

      // Inspect fixture.ktx2 for Validated payload
      await panelFrame.locator('button:has-text("fixture.ktx2")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(500);
      const ktxPanelText = await panelFrame.locator("section").textContent();
      assert.ok(
        ktxPanelText?.includes("Validated payload"),
        `Expected Validated payload on fixture.ktx2, got: ${ktxPanelText}`,
      );

      await panelFrame.getByRole("button", { name: "Inspect", exact: true }).first().evaluate((el) => el.click());
      await panelFrame.getByRole("region", { name: "Inspector" }).locator("canvas").waitFor();
      await panelFrame.locator('button:has-text("fixture.hdr")').first().evaluate((el) => el.click());
      await panelFrame.getByRole("button", { name: "Inspect", exact: true }).first().evaluate((el) => el.click());
      await panelFrame.getByRole("slider", { name: "Exposure" }).waitFor();

      const require = createRequire(import.meta.url);
      const testEncoder = createRequire(require.resolve("@types/three/package.json")).resolve("meshoptimizer/encoder");
      const { MeshoptEncoder } = await import(pathToFileURL(testEncoder));
      await MeshoptEncoder.ready;
      const originalFixture = createFixtureAssets().models["fixture.glb"][1];
      const largeFixture = makeLargeFixtureGlb(originalFixture, 24 * 1024 * 1024, true);
      const meshoptFixture = makeMeshoptFixtureGlb(originalFixture, MeshoptEncoder.encodeGltfBuffer.bind(MeshoptEncoder));
      const additionalViewerPixels = {};
      for (const [name, buffer] of [["large-preview.glb", largeFixture], ["meshopt-preview.glb", meshoptFixture]]) {
        const modelFilter = panelFrame.getByRole("button", { name: /^3D$/i });
        if (await modelFilter.getAttribute("aria-pressed") !== "true") await modelFilter.evaluate((el) => el.click());
        await panelFrame.locator("#local-model-file").setInputFiles({ name, mimeType: "model/gltf-binary", buffer });
        await panelFrame.getByRole("button", { name: "3D view", exact: true }).evaluate((el) => el.click());
        const canvas = panelFrame.getByRole("region", { name: "3D view" }).locator("canvas");
        await canvas.waitFor({ timeout: 12000 }).catch(async (error) => {
          console.error(name, await panelFrame.locator("body").innerText(), dtErrors);
          throw error;
        });
        await panelFrame.getByRole("button", { name: "Fit view" }).waitFor();
        const pixels = await canvas.evaluate((element) => new Promise((resolve) => {
          [...element.closest("section").parentElement.parentElement.querySelectorAll("button")]
            .find((button) => button.textContent === "Fit view").click();
          requestAnimationFrame(() => {
            const gl = element.getContext("webgl2");
            const data = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
            gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, data);
            resolve(data.filter((value, index) => index % 4 === 3 && value > 0).length);
          });
        }));
        assert.ok(pixels > 100, `${name} should render more than 100 pixels, observed ${pixels}`);
        additionalViewerPixels[name] = pixels;
      }
      console.log({ additionalViewerPixels });

      await panelFrame.getByRole("button", { name: "Fonts", exact: true }).evaluate((el) => el.click());
      const fontTile = panelFrame.locator('button:has-text("fixture.woff2")').first();
      await fontTile.scrollIntoViewIfNeeded();
      const fontThumb = fontTile.locator('img[data-font-thumbnail="true"]');
      await fontThumb.waitFor();
      assert.equal(await fontThumb.evaluate((img) => img.decode().then(() => img.naturalWidth)), 192);
      assert.equal(await fontThumb.evaluate((img) => img.ownerDocument.fonts.size), 0);
      await fontTile.evaluate((el) => el.click());
      await panelFrame.getByText("FrilLens Fixture", { exact: true }).waitFor();
      const fontIframe = panelFrame.locator('iframe[title="Font preview"]');
      await fontIframe.waitFor();
      await panelFrame.getByRole("textbox", { name: "Sample text" }).fill("ABBA 00");
      const sampleLocator = panelFrame.frameLocator('iframe[title="Font preview"]').locator("body");
      await sampleLocator.getByText("ABBA 00", { exact: true }).waitFor();
      await panelFrame.getByRole("slider", { name: /wght/i }).waitFor();
      assert.equal(await fontIframe.evaluate((frame) => frame.contentDocument.fonts.size), 1);
      assert.equal(await panelFrame.locator('iframe[title="Font preview"]').evaluate((frame) => frame.ownerDocument.fonts.size), 0);
      const [fontDownload] = await Promise.all([
        dtPage.waitForEvent("download"),
        panelFrame.getByRole("button", { name: "Download", exact: true }).last().evaluate((el) => el.click()),
      ]);
      assert.equal(fontDownload.suggestedFilename(), "fixture.woff2");
      assert.deepEqual(readFileSync(await fontDownload.path()), readFileSync(new URL("./fixtures/fixture.woff2", import.meta.url)));
      await panelFrame.getByRole("button", { name: "All", exact: true }).evaluate((el) => el.click());

      // Stop clears results
      await panelFrame.getByRole("switch", { name: /detection/i, checked: true }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      assert.equal(await panelFrame.locator("ul li").count(), 0);

      // 1c. Verify DOM coverage (open Shadow DOM + image-set + iframe) & Network edge cases (extensionless promotion + decompression bomb block)
      await page.goto(`${primaryOrigin}/dom-coverage.html`, { waitUntil: "networkidle" });
      await dtPage.waitForTimeout(400);
      await panelFrame.getByRole("switch", { name: /detection/i, checked: false }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(1000);
      const domCoverageList = await panelFrame.locator("ul").first().textContent();
      assert.ok(
        domCoverageList?.includes("rgb.png") &&
          domCoverageList?.includes("indexed.png") &&
          domCoverageList?.includes("fixture.gif") &&
          domCoverageList?.includes("cors-ok.png"),
        `Missing Shadow DOM, ::marker, iframe, or border-image assets on /dom-coverage.html: ${domCoverageList}`,
      );
      await panelFrame.getByRole("switch", { name: /detection/i, checked: true }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);

      await page.goto(`${primaryOrigin}/network.html`, { waitUntil: "networkidle" });
      await dtPage.waitForTimeout(500);
      await panelFrame.getByRole("switch", { name: /detection/i, checked: false }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(1000);
      await panelFrame.locator('button:has-text("extensionless-png")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(400);
      const extlessText = await panelFrame.locator("section").textContent();
      assert.ok(extlessText?.includes("12 × 8"), `Extensionless PNG should preview 12 × 8, got: ${extlessText}`);
      const safeModeButton = panelFrame.getByRole("button", { name: "Safe", exact: true });
      assert.equal(await safeModeButton.getAttribute("aria-pressed"), "true");
      await safeModeButton.click();
      await panelFrame.locator('button:has-text("bomb.png")').first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(400);
      const bombText = await panelFrame.locator("section").textContent();
      assert.ok(
        bombText?.toLowerCase().includes("limit") || bombText?.toLowerCase().includes("exceeded") || bombText?.toLowerCase().includes("failed"),
        `Decompression bomb must be blocked cleanly, got: ${bombText}`,
      );
      await panelFrame.getByRole("switch", { name: /detection/i, checked: true }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);

      // Recover SVG effects, preserve query identities and keep inspection ON after reload.
      await panelFrame.getByRole("switch", { name: /detection/i, checked: false }).evaluate((el) => el.click());
      await panelFrame.getByRole("checkbox", { name: /foreign-extensionless/i }).first().waitFor();
      assert.equal(await panelFrame.getByRole("checkbox", { name: /foreign-extensionless/i }).count(), 2);
      await panelFrame.getByRole("searchbox").fill("download-only.png");
      await panelFrame.locator('button:has-text("download-only.png")').first().evaluate((el) => el.click());
      const originalButton = panelFrame.getByRole("button", { name: "Download original (unverified)", exact: true });
      await originalButton.waitFor();
      const consent = dtPage.waitForEvent("dialog", { timeout: 5000 });
      const clickOriginal = originalButton.evaluate((el) => el.click());
      const confirmation = await consent;
      try {
        assert.equal(confirmation.type(), "confirm");
        assert.match(confirmation.message(), /^The original URL response is not verified\./);
      } catch (error) {
        await confirmation.dismiss();
        throw error;
      }
      await confirmation.accept();
      await clickOriginal;
      await panelFrame.getByText("Original download completed.", { exact: true }).waitFor();
      await panelFrame.getByRole("searchbox").fill("");
      // Unsafe SVG inspection is still available after explicitly disabling Safe.
      const safeMode = panelFrame.getByRole("button", { name: "Safe", exact: true });
      if (await safeMode.getAttribute("aria-pressed") === "true") await safeMode.click();
      await panelFrame.locator('button:has-text("recovered-effects.svg")').first().evaluate((el) => el.click());
      const safeSvgButton = panelFrame.getByRole("button", { name: "Download sanitized SVG", exact: true });
      const readySvgButton = safeSvgButton.and(panelFrame.locator("button:enabled"));
      await readySvgButton.waitFor();
      const [safeSvg] = await Promise.all([
        dtPage.waitForEvent("download"),
        readySvgButton.evaluate((el) => el.click()),
      ]);
      assert.equal(safeSvg.suggestedFilename(), "recovered-effects.sanitized.svg");
      const sanitized = readFileSync(await safeSvg.path(), "utf8");
      assert.match(sanitized, /linearGradient/);
      assert.match(sanitized, /mask=/);
      assert.doesNotMatch(sanitized, /<script|onclick=/i);
      await safeMode.click();
      assert.equal(await safeMode.getAttribute("aria-pressed"), "true");
      await panelFrame.getByRole("checkbox", { name: /recovered-effects.svg/i }).waitFor({ state: "hidden" });
      const selectAll = panelFrame.getByRole("checkbox", { name: "Select visible", exact: true });
      await selectAll.check();
      const selectedCounts = await selectAll.evaluate((input) => input.parentElement.textContent.match(/Selected: (\d+)\/(\d+)/)?.slice(1).map(Number));
      assert.ok(selectedCounts && selectedCounts[0] <= selectedCounts[1]);
      assert.equal(await panelFrame.getByRole("checkbox", { name: /recovered-effects.svg/i }).count(), 0);
      await selectAll.uncheck();
      const reloaded = page.waitForEvent("load");
      await panelFrame.getByRole("button", { name: "Reload without cache", exact: true }).evaluate((el) => el.click());
      await reloaded;
      await panelFrame.getByRole("switch", { name: /detection/i, checked: true }).waitFor();
      assert.equal(await safeSvgButton.count(), 0, "Reload retained a selected asset");
      await panelFrame.getByRole("checkbox", { name: /foreign-extensionless/i }).first().waitFor();
      await panelFrame.getByRole("switch", { name: /detection/i, checked: true }).evaluate((el) => el.click());

      // Full WebM recording and document-local Blob, plus stream metadata.
      await page.goto(`${primaryOrigin}/media.html`, { waitUntil: "networkidle" });
      await panelFrame.getByRole("switch", { name: /detection/i, checked: false }).evaluate((el) => el.click());
      await panelFrame.getByRole("button", { name: "Video", exact: true }).evaluate((el) => el.click());
      await panelFrame.locator('button:has-text("fixture.webm")').first().evaluate((el) => el.click());
      await panelFrame.locator("video").first().waitFor();
      const webmButton = panelFrame.getByRole("button", { name: "Download", exact: true }).last().and(panelFrame.locator("button:enabled"));
      await webmButton.waitFor();
      const [webm] = await Promise.all([
        dtPage.waitForEvent("download"),
        webmButton.evaluate((el) => el.click()),
      ]);
      assert.equal(webm.suggestedFilename(), "fixture.webm");
      assert.equal(sha256Bytes(readFileSync(await webm.path())), sha256Bytes(readFileSync(new URL("./fixtures/fixture.webm", import.meta.url))));
      const mp4Tile = panelFrame.locator('button:has-text("fixture.mp4")').first();
      await mp4Tile.evaluate((el) => el.click());
      const mp4Button = panelFrame.getByRole("button", { name: "Download", exact: true }).last().and(panelFrame.locator("button:enabled"));
      await mp4Button.waitFor();
      await panelFrame.locator('video[src^="blob:"]').first().waitFor();
      const [mp4] = await Promise.all([
        dtPage.waitForEvent("download"),
        mp4Button.evaluate((el) => el.click()),
      ]);
      assert.equal(mp4.suggestedFilename(), "fixture.mp4");
      assert.equal(sha256Bytes(readFileSync(await mp4.path())), sha256Bytes(readFileSync(new URL("./fixtures/fixture.mp4", import.meta.url))));
      const localMedia = panelFrame.getByRole("button", { name: /video-[0-9]+/ });
      await localMedia.nth(1).waitFor();
      await localMedia.nth(0).evaluate((el) => el.click());
      const previewDetail = panelFrame.getByRole("heading", { name: "Preview", exact: true }).locator("..");
      await previewDetail.getByRole("paragraph").filter({ hasText: /^Stream or document-local Blob$/ }).waitFor();
      assert.equal(await previewDetail.locator("video").count(), 0);
      await localMedia.nth(1).evaluate((el) => el.click());
      await previewDetail.locator('video[src^="blob:"]').waitFor();

      await panelFrame.locator('button:has-text("stream.m3u8")').first().evaluate((el) => el.click());
      await previewDetail.getByRole("paragraph").filter({ hasText: /^Streaming manifest$/ }).waitFor();
      assert.equal(await previewDetail.locator("video").count(), 0);
      await panelFrame.getByRole("switch", { name: /detection/i, checked: true }).evaluate((el) => el.click());

      // Return to primary fixture page for Motion / Shader / GPU checks
      await page.goto(`${primaryOrigin}/`, { waitUntil: "networkidle" });
      await dtPage.waitForTimeout(400);

      // 2. Motion Inspector
      await panelFrame.getByRole("button", { name: /Motion Inspector/i }).first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);
      await panelFrame.getByRole("button", { name: /Scan document/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(500);
      const motionText = await panelFrame.locator("section").textContent();
      assert.ok(motionText?.includes("pulse-box"), "Motion Inspector did not capture pulse-box animation");

      // 3. Shader Inspector: Start, enable runtime hook, render WebGL frame, collect runtime, stop & verify cleanup
      await panelFrame.getByRole("button", { name: /Shader Inspector/i }).first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);
      await panelFrame.getByRole("button", { name: /^Start$/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(400);
      await panelFrame.getByRole("button", { name: /Enable runtime hook/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      await page.click("#draw");
      await page.evaluate(() => {
        const c = document.querySelector("#gl-canvas");
        const gl = c.getContext("webgl2") || c.getContext("webgl");
        const s = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(s, "precision mediump float;\nvoid main(){ gl_FragColor = vec4(0.2,0.4,0.6,1.0); }");
      });
      await dtPage.waitForTimeout(200);
      await panelFrame.getByRole("button", { name: /Collect runtime/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(400);
      const shaderText = await panelFrame.locator("section").textContent();
      assert.ok(
        shaderText?.includes("inline-vert.glsl") && shaderText?.includes("runtime-"),
        `Shader Inspector missing inline or runtime-hook shaders: ${shaderText}`,
      );
      await panelFrame.getByText("inline-vert.glsl", { exact: true }).first().evaluate((el) => el.click());
      const find = panelFrame.getByRole("textbox", { name: "Find in shader" });
      await find.fill("gl_Position");
      await panelFrame.getByRole("button", { name: "Find next" }).evaluate((el) => el.click());
      const selectedText = await panelFrame.locator("#shader-source").evaluate((field) =>
        field.value.slice(field.selectionStart, field.selectionEnd),
      );
      assert.equal(selectedText, "gl_Position", "Shader search did not select the original text");
      await panelFrame.getByRole("button", { name: /^Stop$/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      const leakedShaderHook = await page.evaluate(() => Boolean(window.__frillens_shader_hook__));
      assert.equal(leakedShaderHook, false, "Shader hook leaked after Stop!");

      // 4. GPU Inspector: Start capture, render WebGL frame, wait for live polling update, Stop capture, verify cleanup
      await panelFrame.getByRole("button", { name: /GPU Inspector/i }).first().evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);
      await panelFrame.getByRole("button", { name: /Start capture/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      await page.click("#draw");
      await page.evaluate(() => {
        const canvas = document.querySelector("#gl-canvas");
        const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
        const resource = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, resource);
        gl.bufferData(gl.ARRAY_BUFFER, 128, gl.STATIC_DRAW);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array([1]));
        gl.deleteBuffer(resource);
      });
      await dtPage.waitForTimeout(600);
      const liveGpuText = await panelFrame.locator("section").textContent();
      assert.ok(liveGpuText?.includes("Draw calls"), "Live GPU Inspector summary missing during polling");
      await panelFrame.getByRole("button", { name: /Stop capture/i }).evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      const gpuText = await panelFrame.locator("section").textContent();
      assert.ok(gpuText?.includes("Draw calls"), "GPU Inspector summary missing");
      assert.ok(gpuText?.includes("Compute dispatches"), "GPU dispatch counter missing");
      const sizeRequests = await panelFrame.getByText("Numeric buffer size requests (B)", { exact: true })
        .evaluate((label) => Number(label.nextElementSibling?.textContent));
      assert.ok(sizeRequests >= 128, "GPU capture needs the actual numeric buffer size argument");
      assert.ok(gpuText?.includes("Main-thread frame cadence"), "Capture cadence missing");
      const leakedGpuHook = await page.evaluate(() => Boolean(window.__frillens_gpu_capture__));
      assert.equal(leakedGpuHook, false, "GPU capture hook leaked after Stop capture!");

      // 5. Popup light/dark render check
      const popupPage = await context.newPage();
      const popupErrors = [];
      popupPage.on("pageerror", (e) => popupErrors.push(e.message));
      await popupPage.goto(`chrome-extension://${extId}/popup.html`);
      await popupPage.waitForTimeout(300);
      await popupPage.emulateMedia({ colorScheme: "dark" });
      await popupPage.waitForTimeout(200);
      await popupPage.screenshot({ path: resolve(ARTIFACT_DIR, "popup-dark.png") });
      const worker = readdirSync(resolve(EXTENSION_DIR, "assets")).find((file) => /^asset\.worker-.*\.js$/.test(file));
      assert.ok(worker);
      const shaderWorker = await popupPage.evaluate((path) => new Promise((resolve, reject) => {
        const worker = new Worker(path, { type: "module" });
        worker.onerror = (error) => {
          worker.terminate();
          reject(error.message);
        };
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
        worker.postMessage({
          kind: "run", id: 33, session: 1,
          job: {
            operation: "shader.inspect", language: "wgsl", stage: "unknown",
            source: "@compute @workgroup_size(8, 4) fn main() {}",
          },
        });
      }), `/assets/${worker}`);
      assert.deepEqual(shaderWorker.result.workgroups, ["8, 4"]);
      await popupPage.close();

      assert.equal(dtErrors.length, 0, `DevTools errors: ${dtErrors.join("; ")}`);
      assert.equal(popupErrors.length, 0, `Popup errors: ${popupErrors.join("; ")}`);

      await cdp.close();
      return {
        browserVersion: version,
        additionalViewerPixels,
        extensionId: extId,
        devtoolsErrors: dtErrors,
        popupErrors,
        svgRecovery: true,
        cacheBypassReloadRetainedDetection: true,
        nativeOriginalCompleted: true,
        originalWebmExport: true,
        originalMp4Export: true,
        streamingManifestMetadata: true,
        documentLocalVideoBlob: true,
        mediaSourceMetadata: true,
        shaderWorkerWorkgroups: shaderWorker.result.workgroups,
        shaderHookCleaned: !leakedShaderHook,
        gpuHookCleaned: !leakedGpuHook,
      };
    } catch (err) {
      await cdp.close().catch(() => {});
      throw err;
    }
  } finally {
    await context.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function verifyQuickViews(primaryOrigin, manifest, directReport) {
  const scratch = mkdtempSync(resolve(tmpdir(), "frillens-quick-e2e-"));
  const extension = resolve(scratch, "extension");
  cpSync(EXTENSION_DIR, extension, { recursive: true });
  const manifestPath = resolve(extension, "manifest.json");
  const testManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  // The production JS runs unchanged. A loopback-only grant lets ordinary
  // extension tabs exercise the UI without accepting a native permission dialog.
  testManifest.host_permissions = ["http://127.0.0.1/*"];
  writeFileSync(manifestPath, JSON.stringify(testManifest));
  let context;
  try {
    context = await chromium.launchPersistentContext(resolve(scratch, "profile"), {
      headless: false,
      channel: "chromium",
      acceptDownloads: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const origin = new URL(worker.url()).origin === "null"
      ? `chrome-extension://${new URL(worker.url()).host}`
      : new URL(worker.url()).origin;
    const website = context.pages()[0];
    await website.goto(`${primaryOrigin}/`);
    const bootstrap = await context.newPage();
    await bootstrap.goto(`${origin}/sidepanel.html`);
    const capture = (view) => {
      const errors = [];
      view.on("pageerror", (error) => errors.push(error.message));
      return errors;
    };
    const websiteWindow = await worker.evaluate(async (url) =>
      (await chrome.tabs.query({ url }))[0].windowId,
      `${primaryOrigin}/*`,
    );
    // Active tabs are per browser window. The fixture remains active in its
    // own window while an ordinary, visible extension tab stands in for each
    // attached surface. Redirect only the view's current-window lookup.
    async function detachedView(name) {
      const created = context.waitForEvent("page");
      await bootstrap.evaluate((url) => chrome.windows.create({ url }), `${origin}/${name}.html`);
      const view = await created;
      await view.waitForLoadState();
      await view.addInitScript(({ windowId, quick }) => {
        if (!globalThis.chrome?.runtime || !chrome.tabs?.query) return;
        if (quick) {
          const traffic = { messages: [], platformLookups: 0 };
          window.__frillensTestTraffic = traffic;
          const send = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = (message, ...args) => {
            traffic.messages.push(message?.type);
            return send(message, ...args);
          };
          const platform = chrome.runtime.getPlatformInfo.bind(chrome.runtime);
          chrome.runtime.getPlatformInfo = (...args) => {
            traffic.platformLookups += 1;
            return platform(...args);
          };
        }
        const download = chrome.downloads.download.bind(chrome.downloads);
        window.__frillensDownloadNames = [];
        chrome.downloads.download = (options, ...args) => {
          window.__frillensDownloadNames.push(options.filename);
          return download(options, ...args);
        };
        const counters = { contexts: 0, lost: 0, active: 0, peak: 0, raf: 0 };
        window.__frillensRenderCounters = counters;
        const getContext = HTMLCanvasElement.prototype.getContext;
        const tracked = new WeakSet();
        HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
          const ctx = getContext.call(this, kind, ...args);
          if (kind.startsWith("webgl") && ctx && !tracked.has(ctx)) {
            tracked.add(ctx);
            counters.contexts++;
            counters.active++;
            counters.peak = Math.max(counters.peak, counters.active);
            this.addEventListener("webglcontextlost", () => {
              counters.lost++;
              counters.active--;
            }, { once: true });
          }
          return ctx;
        };
        const raf = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (callback) => {
          counters.raf++;
          return raf(callback);
        };
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (filter) => {
          if (!filter.currentWindow) return query(filter);
          const { currentWindow: _currentWindow, ...rest } = filter;
          return query({ ...rest, windowId });
        };
      }, { windowId: websiteWindow, quick: !full });
      return view;
    }
    const popup = await detachedView("popup");
    const sidePanel = await detachedView("sidepanel");
    const errors = [popup, sidePanel].map(capture);
    await bootstrap.close();
    await website.bringToFront();

    async function openView(page, name) {
      const start = performance.now();
      await page.goto(`${origin}/${name}.html`);
      await page.getByRole("switch").and(page.locator("button:enabled")).waitFor();
      return performance.now() - start;
    }

    const startupMs = { popup: [], sidepanel: [] };
    for (let attempt = 0; attempt < 3; attempt++) {
      startupMs.popup.push(await openView(popup, "popup"));
      startupMs.sidepanel.push(await openView(sidePanel, "sidepanel"));
    }
    const popupSwitch = popup.getByRole("switch");
    const panelSwitch = sidePanel.getByRole("switch");
    await popupSwitch.evaluate((node) => node.click());
    await sidePanel.getByRole("searchbox").waitFor();
    assert.equal(await panelSwitch.getAttribute("aria-checked"), "true");

    const beginDiscovery = performance.now();
    await website.evaluate(async () => {
      const img = new Image();
      img.src = "/rgb.png?phase4-late";
      document.body.append(img);
      await img.decode();
      await fetch("/fixture.glb?phase4-late").then((response) => response.arrayBuffer());
    });
    const tile = (page, name) => page.locator("li > button").filter({ has: page.getByText(name, { exact: true }) }).first();
    await Promise.all([popup, sidePanel].map((page) => tile(page, "fixture.glb").waitFor()));
    const discoveryMs = performance.now() - beginDiscovery;
    assert.equal(await popup.getByRole("checkbox", { name: /rgb.png/i }).count(),
      await sidePanel.getByRole("checkbox", { name: /rgb.png/i }).count());

    async function renderModel(view, file) {
      await tile(view, file).evaluate((node) => node.click());
      const start = performance.now();
      const open = view.getByRole("button", { name: "Open 3D View", exact: true });
      await open.waitFor();
      assert.equal(await open.getAttribute("aria-expanded"), "false");
      assert.ok(await open.evaluate((node) => Math.abs(node.getBoundingClientRect().width - node.parentElement.clientWidth) <= 1), "3D action spans the detail content width");
      await open.evaluate((node) => node.click());
      const close = view.getByRole("button", { name: "Close 3D View", exact: true });
      await close.waitFor();
      assert.equal(await close.getAttribute("aria-expanded"), "true");
      const fit = view.getByRole("button", { name: "Fit view", exact: true });
      await fit.waitFor({ timeout: 20_000 });
      await view.bringToFront();
      const pixels = await fit.evaluate((node) => new Promise((resolve) => {
        node.click();
        requestAnimationFrame(() => {
          const canvas = node.closest(".space-y-2").querySelector("canvas");
          const gl = canvas.getContext("webgl2");
          const output = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, output);
          resolve(output.filter((value, index) => index % 4 === 3 && value > 0).length);
        });
      }));
      assert.ok(pixels > 100, `${file} should render: ${pixels}`);
      const ms = performance.now() - start;
      const viewName = new URL(view.url()).pathname.replace(".html", "").slice(1);
      await view.locator("section canvas").screenshot({ path: resolve(ARTIFACT_DIR, `${viewName}-${file}.png`) });
      await website.bringToFront();
      return { pixels, ms };
    }
    const viewers = {};
    for (const [name, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
      viewers[name] = await renderModel(view, "fixture.glb");
      await view.getByRole("slider", { name: "Animation timeline" }).waitFor();
      await view.bringToFront();
      await verifyMeshVisibility(view);
      await view.getByRole("button", { name: "Close 3D View", exact: true }).click();
      await view.getByRole("region", { name: "3D view", exact: true }).waitFor({ state: "detached" });
      const reopen = view.getByRole("button", { name: "Open 3D View", exact: true });
      assert.equal(await reopen.getAttribute("aria-expanded"), "false");
      await reopen.click();
      await view.getByRole("button", { name: "Fit view", exact: true }).waitFor({ timeout: 20_000 });
    }
    await popup.getByRole("button", { name: "Close details", exact: true }).evaluate((node) => node.click());
    assert.equal(await sidePanel.locator("section canvas").count(), 1, "Closing the popup viewer preserves the side panel viewer");
    await website.evaluate(async () => {
      await fetch("/large-quick.glb").then((response) => response.arrayBuffer());
    });
    viewers.largeWebsitePopup = await renderModel(popup, "large-quick.glb");

    await website.evaluate(async () => {
      await Promise.all(["/fixture.woff2", "/fixture.ktx2"].map(async (name) => (await fetch(name)).arrayBuffer()));
    });
    const details = {};
    for (const [name, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
      const close = view.getByRole("button", { name: "Close details", exact: true });
      await close.evaluate((node) => node.click());
      const fontTile = tile(view, "fixture.woff2");
      await fontTile.scrollIntoViewIfNeeded();
      const fontThumb = fontTile.locator('img[data-font-thumbnail="true"]');
      await fontThumb.waitFor();
      assert.equal(await fontThumb.evaluate((img) => img.decode().then(() => img.naturalWidth)), 192);
      assert.equal(await fontThumb.evaluate((img) => img.ownerDocument.fonts.size), 0);
      await fontTile.evaluate((node) => node.click());
      const font = view.locator('iframe[title="Font preview"]');
      await font.waitFor();
      await view.getByRole("textbox", { name: "Sample text" }).fill("FrilLens 04");
      await view.frameLocator('iframe[title="Font preview"]').getByText("FrilLens 04", { exact: true }).waitFor();
      await close.evaluate((node) => node.click());
      await tile(view, "fixture.ktx2").evaluate((node) => node.click());
      const inspectToggle = view.getByRole("button", { name: "Inspect", exact: true });
      await inspectToggle.waitFor();
      assert.equal(await inspectToggle.count(), 1);
      assert.equal((await inspectToggle.innerText()).trim(), "", "Inspect is icon-only");
      assert.equal(await inspectToggle.getAttribute("aria-pressed"), "false");
      const [inspectBox, closeBox] = await Promise.all([inspectToggle.boundingBox(), close.boundingBox()]);
      assert.ok(inspectBox && closeBox, "Inspect and Close are visible");
      assert.ok(Math.abs(inspectBox.y + inspectBox.height / 2 - closeBox.y - closeBox.height / 2) <= 1,
        "Inspect belongs in the detail header row");
      await inspectToggle.evaluate((node) => node.click());
      const texture = view.getByRole("region", { name: "Inspector" }).locator("canvas");
      await texture.waitFor();
      const pixels = await texture.evaluate((canvas) => {
        const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
        return data.filter((value, index) => index % 4 === 3 && value > 0).length;
      });
      assert.ok(pixels > 0, `${name} should paint a KTX2 preview`);
      assert.equal(await inspectToggle.getAttribute("aria-pressed"), "true");
      const channel = view.getByRole("combobox", { name: "Channel", exact: true });
      await channel.selectOption("red");
      const materialToggle = view.getByRole("button", { name: "Material Preview", exact: true });
      await materialToggle.click();
      const sphere = view.locator("[data-material-preview] canvas");
      await sphere.waitFor();
      const mode = view.getByRole("combobox", { name: "Preview mode", exact: true });
      assert.equal(await mode.inputValue(), "baseColor");
      await sphere.evaluate((canvas) => { canvas.dataset.qaMaterial = "original"; });
      await mode.selectOption("normal");
      assert.equal(await sphere.getAttribute("data-qa-material"), "original", "changing the map slot reuses the context");
      await view.bringToFront();
      const spherePixels = await sphere.evaluate((canvas) => new Promise((resolve) => {
        canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -50, cancelable: true }));
        requestAnimationFrame(() => {
          const gl = canvas.getContext("webgl2");
          const output = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
          gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, output);
          resolve(output.filter((value, index) => index % 4 === 3 && value > 0).length);
        });
      }));
      assert.ok(spherePixels > 100, `${name} should paint a material sphere`);
      await materialToggle.click();
      await sphere.waitFor({ state: "detached" });
      await texture.waitFor();
      assert.equal(await channel.inputValue(), "red", "2D channel selection survives material preview");
      await materialToggle.click();
      await sphere.waitFor();
      await sphere.evaluate((canvas) => canvas.getContext("webgl2").getExtension("WEBGL_lose_context").loseContext());
      await view.getByText("Material preview unavailable. Return to the 2D inspector.", { exact: true }).waitFor();
      await sphere.waitFor({ state: "detached" });
      await materialToggle.click();
      await texture.waitFor();
      await website.bringToFront();
      await inspectToggle.evaluate((node) => node.click());
      await texture.waitFor({ state: "detached" });
      assert.equal(await inspectToggle.getAttribute("aria-pressed"), "false");
      await close.evaluate((node) => node.click());
      await view.locator("section canvas").waitFor({ state: "detached" });
      await tile(view, "fixture.svg").evaluate((node) => node.click());
      const editor = view.getByRole("textbox", { name: "SVG source", exact: true });
      await editor.waitFor();
      const initialSvg = await editor.inputValue();
      const svgPreview = view.getByRole("img", { name: "Preview", exact: true });
      await svgPreview.waitFor();
      const initialUrl = await svgPreview.getAttribute("src");
      const root = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12">';
      const rect = '<rect width="12" height="12" fill="#1186ce"/>';
      const circle = '<circle cx="6" cy="6" r="3" fill="#ffcd49"/>';
      await editor.fill(root + rect + circle + "</svg>");
      const ready = view.locator('button[aria-label="Export edited SVG"]:not([disabled])');
      await ready.waitFor();
      const firstEditedUrl = await svgPreview.getAttribute("src");
      assert.notEqual(firstEditedUrl, initialUrl);
      const editedSource = root + circle + "</svg>";
      await editor.fill(editedSource);
      await ready.waitFor();
      const editedUrl = await svgPreview.getAttribute("src");
      assert.notEqual(editedUrl, firstEditedUrl);
      assert.equal(await svgPreview.evaluate(async (img) => {
        await img.decode();
        const canvas = new OffscreenCanvas(12, 12);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, 1, 1).data[3];
      }), 0, "Deleting the rect removes its rendered pixels");
      await editor.fill(root);
      await view.getByText("Invalid or unrenderable SVG · showing last valid preview", { exact: true }).waitFor();
      assert.equal(await ready.count(), 0);
      assert.equal(await svgPreview.getAttribute("src"), editedUrl);
      await editor.fill(root + circle + "<script>alert(1)</script></svg>");
      await view.getByText("Unsafe or unsupported SVG · showing last valid preview", { exact: true }).waitFor();
      assert.equal(await ready.count(), 0);
      assert.equal(await svgPreview.getAttribute("src"), editedUrl);
      await editor.fill(editedSource);
      await ready.waitFor();
      const [editedDownload] = await Promise.all([
        view.waitForEvent("download"),
        ready.evaluate((node) => node.click()),
      ]);
      await assertDownloadName(view, editedDownload, "fixture-edited.svg");
      assert.equal(readFileSync(await editedDownload.path(), "utf8"), editedSource);
      await view.getByText("File download completed.", { exact: true }).first().waitFor();
      const [sourceDownload] = await Promise.all([
        view.waitForEvent("download"),
        view.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
      ]);
      assert.equal(sha256Bytes(readFileSync(await sourceDownload.path())), manifest.hashes["fixture.svg"]);
      await view.getByText("File download completed.", { exact: true }).first().waitFor();
      await view.getByRole("button", { name: "Reset SVG changes", exact: true }).evaluate((node) => node.click());
      assert.equal(await editor.inputValue(), initialSvg);
      assert.equal(await view.getByRole("button", { name: "Export edited SVG", exact: true }).count(), 0);
      await close.evaluate((node) => node.click());
      details[name] = { font: "isolated WOFF2", texturePixels: pixels, svgEdit: "verified edited and original bytes" };
    }

    let bridgeMessages = null;
    let sampleExports = null;
    if (!full) {
      // Check help, batch policy and local exports with the bridge absent, using
      // original fixtures so download digests can be compared independently.
      const help = popup.getByRole("button", { name: "Inspection help", exact: true });
      await popup.bringToFront();
      await help.hover();
      const tooltip = popup.getByRole("tooltip").filter({ hasText: /browser network records/i });
      await tooltip.waitFor();
      assert.doesNotMatch(await tooltip.innerText(), /open Chrome DevTools/i);
      await popup.keyboard.press("Escape");
      const close = popup.getByRole("button", { name: "Close details", exact: true });
      for (const file of ["fixture.png", "fixture.gif", "animated.webp", "animated.apng", "animated.avif", "fixture.svg"]) {
        await tile(popup, file).evaluate((node) => node.click());
        const image = popup.getByRole("img", { name: "Preview", exact: true });
        await image.waitFor();
        assert.ok(await image.evaluate((img) => img.decode().then(() => img.naturalWidth)));
        if (file === "fixture.png") {
          const [download] = await Promise.all([
            popup.waitForEvent("download"),
            popup.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
          ]);
          assert.equal(sha256Bytes(readFileSync(await download.path())), manifest.hashes["fixture.png"]);
        }
        const animation = directReport.animatedChecks.find(({ url }) => url === `/${file}`);
        if (animation) {
          const [original] = await Promise.all([
            popup.waitForEvent("download"),
            popup.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
          ]);
          assert.equal(sha256Bytes(readFileSync(await original.path())), manifest.hashes[file]);
          const toggle = popup.getByRole("button", { name: "Inspect", exact: true });
          await toggle.click();
          const inspector = popup.getByRole("region", { name: "Inspector", exact: true });
          const canvas = inspector.locator("canvas");
          await canvas.waitFor();
          assert.equal(await image.count(), 0, "Inspector replaces the original preview");
          if (!animation.supported) {
            await inspector.getByText("Frame controls unavailable; static snapshot only.").waitFor();
            assert.equal(await inspector.getByRole("slider", { name: "Frame", exact: true }).count(), 0);
            await close.evaluate((node) => node.click());
            continue;
          }
          const frames = inspector.getByRole("slider", { name: "Frame", exact: true });
          await frames.waitFor();
          assert.equal(await frames.getAttribute("max"), String(animation.frameCount - 1));
          assert.equal(await frames.inputValue(), "0");
          const first = await canvas.evaluate((node) => Array.from(node.getContext("2d").getImageData(0, 0, 1, 1).data));
          await inspector.getByRole("button", { name: "Play", exact: true }).click();
          await popup.waitForFunction(() => document.querySelector('section[aria-label="Inspector"] input[type="range"]')?.value !== "0");
          await inspector.getByRole("button", { name: "Pause", exact: true }).click();
          await frames.press("End");
          assert.equal(await frames.inputValue(), String(animation.frameCount - 1));
          await popup.waitForFunction((previous) => {
            const node = document.querySelector('section[aria-label="Inspector"] canvas');
            if (!node) return false;
            const pixel = Array.from(node.getContext("2d").getImageData(0, 0, 1, 1).data);
            return pixel.some((value, index) => value !== previous[index]);
          }, first);
          assert.equal(await inspector.getByRole("button", { name: "Play", exact: true }).count(), 1);
          await inspector.getByRole("combobox", { name: "Channel" }).selectOption("red");
          const expected = await canvas.evaluate((node) => ({
            width: node.width,
            height: node.height,
            pixels: Array.from(node.getContext("2d").getImageData(0, 0, node.width, node.height).data),
          }));
          const [snapshot] = await Promise.all([
            popup.waitForEvent("download"),
            inspector.getByRole("button", { name: "Download inspected PNG", exact: true }).click(),
          ]);
          const stem = file.slice(0, file.lastIndexOf("."));
          await assertDownloadName(popup, snapshot, `${stem}-red-frame${String(animation.frameCount).padStart(3, "0")}.png`);
          const actual = await popup.evaluate(async (bytes) => {
            const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
            try {
              const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
              const context = canvas.getContext("2d");
              context.drawImage(bitmap, 0, 0);
              return {
                width: bitmap.width,
                height: bitmap.height,
                pixels: Array.from(context.getImageData(0, 0, bitmap.width, bitmap.height).data),
              };
            } finally {
              bitmap.close();
            }
          }, Array.from(readFileSync(await snapshot.path())));
          assert.deepEqual(actual, expected, "Exported PNG matches the inspected channel pixels");
          await toggle.click();
          await image.waitFor();
        }
        await close.evaluate((node) => node.click());
      }
      for (const file of ["fixture.avif", "fixture.webp"]) {
        await tile(popup, file).evaluate((node) => node.click());
        await popup.getByRole("button", { name: "Inspect", exact: true }).waitFor();
        await close.evaluate((node) => node.click());
      }
      const animatedFilter = popup.getByRole("button", { name: "Animated", exact: true });
      const allFilter = popup.getByRole("button", { name: "All", exact: true });
      await animatedFilter.evaluate((node) => node.click());
      for (const file of ["fixture.gif", "animated.webp", "animated.apng", "animated.avif"])
        await tile(popup, file).waitFor();
      for (const file of ["fixture.png", "fixture.webp", "fixture.avif"])
        assert.equal(await tile(popup, file).count(), 0, file);
      await allFilter.evaluate((node) => node.click());

      await popup.evaluate(() => {
        window.frillensTestTypeSupported = ImageDecoder.isTypeSupported;
        ImageDecoder.isTypeSupported = async () => false;
      });
      await tile(popup, "animated.webp").evaluate((node) => node.click());
      await popup.getByRole("button", { name: "Inspect", exact: true }).click();
      await popup.getByText("Frame controls unavailable; static snapshot only.").waitFor();
      assert.ok(await popup.getByRole("button", { name: "Download inspected PNG", exact: true }).isEnabled());
      await close.evaluate((node) => node.click());
      await popup.evaluate(() => { ImageDecoder.isTypeSupported = window.frillensTestTypeSupported; });

      const safe = popup.getByRole("button", { name: "Safe", exact: true });
      assert.equal(await safe.getAttribute("aria-pressed"), "true");
      await safe.evaluate((node) => node.click());
      assert.equal(await safe.getAttribute("aria-pressed"), "false");
      await safe.evaluate((node) => node.click());
      for (const name of ["fixture.png", "rgb.png"]) {
        const checkbox = popup.getByRole("checkbox", { name: new RegExp(name.replace(".", "\\."), "i") }).first();
        await checkbox.evaluate((node) => node.click());
        assert.ok(await checkbox.isChecked(), `Expected selected asset ${name}`);
      }
      const [archive] = await Promise.all([
        popup.waitForEvent("download"),
        popup.getByRole("button", { name: "Download (ZIP)", exact: true }).evaluate((node) => node.click()),
      ]);
      const archivePath = await archive.path();
      for (const name of ["fixture.png", "rgb.png"]) {
        assert.equal(sha256Bytes(execFileSync("unzip", ["-p", archivePath, name])), manifest.hashes[name]);
      }
      sampleExports = { individual: "fixture.png", archive: ["fixture.png", "rgb.png"] };

      await website.evaluate(async () => {
        await Promise.all(["/embedded-fixture.gltf", "/fixture.hdr"].map(async (name) => (await fetch(name)).arrayBuffer()));
      });
      viewers.embeddedGltf = await renderModel(popup, "embedded-fixture.gltf");
      await close.evaluate((node) => node.click());
      await tile(popup, "fixture.hdr").evaluate((node) => node.click());
      await popup.getByRole("button", { name: "Inspect", exact: true }).first().evaluate((node) => node.click());
      const hdr = popup.getByRole("region", { name: "Inspector" }).locator("canvas");
      await hdr.waitFor();
      assert.ok(await hdr.evaluate((canvas) => canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.some((channel) => channel > 0)));
      await close.evaluate((node) => node.click());

      await website.goto(`${primaryOrigin}/media.html`);
      for (const [file, tag] of [["fixture.webm", "video"], ["fixture.wav", "audio"]]) {
        await tile(popup, file).evaluate((node) => node.click());
        await popup.waitForFunction((tag) => [...document.querySelectorAll(`section ${tag}[controls]`)].some((media) => media.readyState >= 1 && media.duration > 0), tag);
        assert.equal(await popup.locator(`section ${tag}[controls]`).evaluate((media) => media.paused), true);
        await close.evaluate((node) => node.click());
      }

      bridgeMessages = await Promise.all([popup, sidePanel].map((view) => view.evaluate(() => window.__frillensTestTraffic)));
      for (const traffic of bridgeMessages) {
        assert.equal(traffic.platformLookups, 0);
        assert.ok(traffic.messages.includes("frillens-quick-detection"));
        assert.ok(!traffic.messages.some((type) => /frillens-(?:recorded|devtools)/.test(type)));
      }
    }

    const activation = await popupSwitch.getAttribute("aria-checked");
    assert.equal(activation, "true");
    await popupSwitch.evaluate((node) => node.click());
    await sidePanel.getByText("OFF", { exact: true }).waitFor();
    assert.equal(await sidePanel.locator("canvas").count(), 0);
    await panelSwitch.evaluate((node) => node.click());
    await popup.getByRole("searchbox").waitFor();
    assert.equal(await popupSwitch.getAttribute("aria-checked"), "true");

    let handoff = "large media fixtures unavailable";
    let sharedOriginalDownload = "large media fixtures unavailable";
    if (existsSync(resolve(".output/processing-fixtures/50-mib.mp4"))) {
      await website.goto(`${primaryOrigin}/large-media.html`);
      await tile(popup, "50-mib.mp4").waitFor();
      if (!full) {
        await tile(sidePanel, "50-mib.mp4").evaluate((node) => node.click());
        await sidePanel.getByText("Supported structure checked through end of file", { exact: true }).waitFor();
        await sidePanel.getByRole("button", { name: "Close details", exact: true }).evaluate((node) => node.click());
      }
      await popup.evaluate(() => Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }));
      await popup.getByRole("checkbox", { name: /50-mib.mp4/i }).evaluate((node) => node.click());
      const zip = popup.getByRole("button", { name: "Download (ZIP)", exact: true });
      await zip.evaluate((node) => node.click());
      const dialog = popup.getByRole("dialog", { name: "Continue in Side Panel?" });
      await dialog.waitFor();
      assert.equal(await dialog.getByRole("button", { name: "Continue Here" }).count(), 0);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).evaluate((node) => node.click());
      assert.equal(await sidePanel.getByRole("checkbox", { name: /50-mib.mp4/i }).isChecked(), false);
      await zip.evaluate((node) => node.click());
      const open = dialog.getByRole("button", { name: /open side panel/i }).and(dialog.locator("button:enabled"));
      await open.evaluate((node) => node.click());
      await sidePanel.getByText("Selection restored. Use the action below to continue.", { exact: true }).waitFor();
      assert.equal(await sidePanel.getByRole("checkbox", { name: /50-mib.mp4/i }).isChecked(), true);
      handoff = "cancelled then restored ZIP selection without starting an export";
      await tile(popup, "50-mib.mp4").evaluate((node) => node.click());
      const original = popup.getByRole("button", { name: "Download original (unverified)", exact: true });
      await original.waitFor();
      const consent = popup.waitForEvent("dialog");
      const click = original.evaluate((node) => node.click());
      const confirmation = await consent;
      assert.equal(confirmation.type(), "confirm");
      await confirmation.accept();
      await click;
      await popup.getByText("Original download completed.", { exact: true }).waitFor();
      await tile(sidePanel, "50-mib.mp4").evaluate((node) => node.click());
      await sidePanel.getByText("Original download completed.", { exact: true }).waitFor();
      sharedOriginalDownload = "Chrome completed the Popup original and Side Panel recovered its status";
    }
    let localAssets;
    if (!full) {
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/local-assets.html`);
      localAssets = {};
      let staleName;
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        const close = view.getByRole("button", { name: "Close details", exact: true });
        const listed = view.locator("li > button span[title]").filter({ hasText: /^(?:data|blob)-\d+(?:\.[a-z]+)?$/ });
        await listed.nth(14).waitFor();
        const names = (await listed.allTextContents())
          .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
        assert.equal(names.length, 15, "Foreign-origin Blob models are omitted");
        assert.equal(names.filter((name) => /^blob-\d+$/.test(name)).length, 10,
          "Blob thumbnails must leave sources unread before selection");
        if (surface === "popup") staleName = names[14];
        const expected = ["fixture.png", "fixture.jpg", "fixture.gif", "fixture.webp", "fixture.svg"];
        const outputs = {};
        const downloadOriginal = async (name, fixture) => {
          const [download] = await Promise.all([
            view.waitForEvent("download"),
            view.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
          ]);
          const sha = sha256Bytes(readFileSync(await download.path()));
          assert.equal(sha, manifest.hashes[fixture], name);
          outputs[name] = sha;
        };
        for (const [i, fixture] of [...expected, ...expected].entries()) {
          const name = names[i];
          await tile(view, name).evaluate((node) => node.click());
          const image = view.getByRole("img", { name: "Preview", exact: true });
          await image.waitFor({ timeout: 10_000 }).catch(async (error) => {
            throw new Error(`${surface} ${name} (${fixture}) did not preview: ${await view.locator('p[role="status"]').allTextContents()}`, { cause: error });
          });
          assert.ok(await image.evaluate((node) => node.decode().then(() => node.naturalWidth)));
          await downloadOriginal(name, fixture);
          await close.evaluate((node) => node.click());
        }
        for (const [i, fixture] of ["fixture.glb", "embedded-fixture.gltf"].entries()) {
          const name = names[10 + i];
          await renderModel(view, name);
          await downloadOriginal(name, fixture);
          await close.evaluate((node) => node.click());
        }
        await view.getByRole("button", { name: "Safe", exact: true }).evaluate((node) => node.click());
        for (const name of names.slice(12, 14)) {
          await tile(view, name).evaluate((node) => node.click());
          await view.getByText(/^(Source unavailable|Export restricted)$/i).last().waitFor();
          assert.equal(await view.getByRole("img", { name: "Preview", exact: true }).count(), 0);
          assert.equal(await view.getByRole("button", { name: /^(Open|Close) 3D View$/ }).count(), 0);
          await close.evaluate((node) => node.click());
        }
        await view.getByRole("button", { name: "Safe", exact: true }).evaluate((node) => node.click());
        localAssets[surface] = outputs;
      }
      await website.evaluate(() => window.removeLocalModelReference());
      await tile(popup, staleName).evaluate((node) => node.click());
      await popup.getByText("Source unavailable", { exact: true }).last().waitFor();
      localAssets.staleReferenceRejected = true;
    }
    let rasterExports;
    if (!full) {
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/`);
      rasterExports = {};
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        await view.bringToFront();
        const close = view.getByRole("button", { name: "Close details", exact: true });
        await tile(view, "fixture.png").evaluate((node) => node.click());
        const openExportButton = view.getByRole("button", { name: "Export", exact: true });
        await openExportButton.focus();
        await view.keyboard.press("Enter");
        const dialog = view.getByRole("dialog", { name: "Export", exact: true });
        await dialog.waitFor();
        const form = dialog.getByRole("form", { name: "Export", exact: true });
        const format = form.getByRole("combobox", { name: "Format", exact: true });
        const quality = form.getByRole("slider", { name: "Quality" });
        const width = form.getByRole("spinbutton", { name: "Width", exact: true });
        const height = form.getByRole("spinbutton", { name: "Height", exact: true });
        const exportButton = form.getByRole("button", { name: "Export", exact: true });

        // Verify initial focus, forward/backward Tab containment, no background focus, and Escape restoration.
        assert.equal(await format.evaluate((node) => document.activeElement === node), true, "Initial focus lands on Format select");
        for (let step = 0; step < 6; step += 1) {
          await view.keyboard.press("Tab");
          assert.equal(
            await dialog.evaluate((node) => node.contains(document.activeElement)),
            true,
            `Tab step ${step + 1} stays contained inside Export dialog`,
          );
        }
        assert.equal(await format.evaluate((node) => document.activeElement === node), true, "Tab wraps forward back to Format select");
        await view.keyboard.press("Shift+Tab");
        assert.equal(await exportButton.evaluate((node) => document.activeElement === node), true, "Shift+Tab wraps backward to Export submit button");
        await view.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.equal(await openExportButton.evaluate((node) => document.activeElement === node), true, "Escape restores focus to Export trigger");

        // Reopen with keyboard for conversion tests.
        await view.keyboard.press("Enter");
        await dialog.waitFor();
        assert.equal(await width.inputValue(), "12");
        assert.equal(await height.inputValue(), "8");
        assert.equal(await quality.count(), 0);
        await width.fill("13");
        assert.ok(await exportButton.isDisabled());
        await width.fill("6");
        assert.equal(await height.inputValue(), "4");
        const aspect = form.getByRole("checkbox", { name: "Lock aspect ratio" });
        await aspect.uncheck();
        await height.fill("3");
        assert.equal(await width.inputValue(), "6");
        await aspect.check();
        assert.equal(await height.inputValue(), "4");

        const results = { focusContained: true, focusRestored: true };
        const save = async (type, extension) => {
          const [download] = await Promise.all([view.waitForEvent("download"), exportButton.click()]);
          const file = `fixture-6x4.${extension}`;
          await assertDownloadName(view, download, file);
          const bytes = readFileSync(await download.path());
          if (type === "png") assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
          else if (type === "jpeg") assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff");
          else {
            assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
            assert.equal(bytes.toString("ascii", 8, 12), "WEBP");
          }
          const image = await view.evaluate(async (bytes) => {
            const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
            try {
              const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
              const context = canvas.getContext("2d");
              context.drawImage(bitmap, 0, 0);
              return {
                width: bitmap.width, height: bitmap.height,
                first: Array.from(context.getImageData(0, 0, 1, 1).data),
                last: Array.from(context.getImageData(bitmap.width - 1, bitmap.height - 1, 1, 1).data)
              };
            } finally {
              bitmap.close();
            }
          }, Array.from(bytes));
          assert.deepEqual([image.width, image.height], [6, 4]);
          await form.getByText("Export complete.", { exact: true }).waitFor();
          return { ...image, bytes: bytes.length, sha256: sha256Bytes(bytes) };
        };
        results.png = await save("png", "png");
        assert.deepEqual(results.png.first, [17, 134, 206, 255]);
        assert.equal(results.png.last[3], 128);

        await format.selectOption("jpeg");
        await form.getByText("JPEG fills transparent areas with white.").waitFor();
        await quality.press("End");
        results.jpeg = await save("jpeg", "jpg");
        assert.equal(results.jpeg.last[3], 255);
        assert.ok(results.jpeg.last[0] > 225 && results.jpeg.last[1] > 195 && results.jpeg.last[2] > 120,
          "JPEG composites partial alpha against white");
        await quality.press("Home");
        const lowQuality = await save("jpeg", "jpg");
        assert.notEqual(lowQuality.sha256, results.jpeg.sha256);
        results.lossyQualityChangedBytes = true;

        await format.selectOption("webp");
        await quality.press("End");
        results.webp = await save("webp", "webp");
        assert.equal(results.webp.last[3], 128);

        // Close modal before clicking background Download control.
        await view.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        const [original] = await Promise.all([
          view.waitForEvent("download"),
          view.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
        ]);
        results.original = sha256Bytes(readFileSync(await original.path()));
        assert.equal(results.original, manifest.hashes["fixture.png"]);

        await openExportButton.click();
        await dialog.waitFor();
        await format.selectOption("webp");
        const issued = await view.evaluate(() => {
          window.frillensTestConvert = OffscreenCanvas.prototype.convertToBlob;
          OffscreenCanvas.prototype.convertToBlob = function () {
            return window.frillensTestConvert.call(this, { type: "image/png" });
          };
          return window.__frillensDownloadNames.length;
        });
        await exportButton.click();
        await form.getByText("Could not export with these settings.", { exact: true }).waitFor();
        assert.equal(await view.evaluate(() => window.__frillensDownloadNames.length), issued);
        results.mimeFallbackRejected = true;

        await view.evaluate(() => {
          OffscreenCanvas.prototype.convertToBlob = async function (options) {
            const image = await window.frillensTestConvert.call(this, options);
            await new Promise((resolve) => { window.frillensReleaseEncoder = resolve; });
            delete window.frillensReleaseEncoder;
            return image;
          };
        });
        await exportButton.click();
        await view.waitForFunction(() => Boolean(window.frillensReleaseEncoder));
        // Close via Escape while encoder is pending: dialog closes immediately,
        // but processing slot stays locked ("settling") across dialog closure and asset replacement.
        await view.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.equal(await openExportButton.isDisabled(), true, "Export remains disabled while cancelled encoder settles");
        await view.getByText("Finishing cancelled export…", { exact: true }).waitFor();
        await tile(view, "rgb.png").evaluate((node) => node.click());
        const rgbExportButton = view.getByRole("button", { name: "Export", exact: true });
        await rgbExportButton.waitFor();
        assert.equal(await rgbExportButton.isDisabled(), true, "Export stays locked across asset replacement until settlement");
        await view.evaluate(() => {
          OffscreenCanvas.prototype.convertToBlob = window.frillensTestConvert;
          window.frillensReleaseEncoder();
        });
        await view.waitForFunction(() => !window.frillensReleaseEncoder);
        await view.waitForFunction(() => !document.querySelector('button[aria-haspopup="dialog"]')?.hasAttribute("disabled"));
        assert.equal(await view.evaluate(() => window.__frillensDownloadNames.length), issued, "Cancelled export cannot initiate a stale download");
        results.closedExportCancelled = true;
        results.settlingLockEnforced = true;

        // Verify a new Export succeeds after the cancelled operation settles.
        await rgbExportButton.click();
        await dialog.waitFor();
        const [afterSettle] = await Promise.all([
          view.waitForEvent("download"),
          dialog.getByRole("button", { name: "Export", exact: true }).click(),
        ]);
        await assertDownloadName(view, afterSettle, "rgb-12x8.png");
        await dialog.getByText("Export complete.", { exact: true }).waitFor();
        await view.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        results.exportAfterSettle = true;

        await tile(view, "animated.webp").evaluate((node) => node.click());
        await view.getByRole("button", { name: "Inspect", exact: true }).waitFor();
        assert.equal(await view.getByRole("button", { name: "Export", exact: true }).count(), 0);
        await close.evaluate((node) => node.click());
        rasterExports[surface] = results;
      }
    }
    let compressedAssets;
    if (!full) {
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/compressed.html`);
      await website.locator('body[data-compressed-ready="true"]').waitFor({ state: "attached" });
      compressedAssets = {};
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        const outcomes = {};
        const close = view.getByRole("button", { name: "Close details", exact: true });
        await view.bringToFront();
        for (const file of ["draco.glb", "draco.gltf", "draco-basis.glb", "etc1s.ktx2", "uastc.ktx2"]) {
          const card = tile(view, file);
          await card.waitFor();
          await card.scrollIntoViewIfNeeded();
          const thumbnail = card.locator("[data-advanced-thumbnail]");
          await thumbnail.waitFor({ timeout: 25_000 }).catch(async (error) => {
            throw new Error(`${surface} ${file} thumbnail unavailable: ${await card.innerText()}`, { cause: error });
          });
          assert.deepEqual(await thumbnail.evaluate(async (img) => {
            await img.decode();
            return [img.naturalWidth, img.naturalHeight];
          }), [192, 112]);
        }
        for (const file of ["draco.glb", "draco.gltf", "draco-basis.glb", "etc1s.ktx2", "uastc.ktx2"]) {
          if (file.endsWith(".ktx2")) {
            await tile(view, file).evaluate((node) => node.click());
            await view.getByRole("button", { name: "Inspect", exact: true }).click();
            const inspector = view.getByRole("region", { name: "Inspector", exact: true });
            const canvas = inspector.locator("canvas");
            await canvas.waitFor();
            const size = await canvas.evaluate((node) => ({
              w: node.width, h: node.height,
              samples: Array.from(node.getContext("2d").getImageData(0, 0, node.width, node.height).data)
            }));
            assert.equal(size.w, 12);
            assert.equal(size.h, 8);
            assert.ok(size.samples.some((byte) => byte > 0));
            await inspector.getByRole("combobox", { name: "Mip levels" }).selectOption("1");
            await inspector.getByText("6 × 4", { exact: true }).waitFor();
            outcomes[file] = { width: size.w, height: size.h };
          } else {
            outcomes[file] = await renderModel(view, file);
          }
          const [download] = await Promise.all([
            view.waitForEvent("download"),
            view.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
          ]);
          const sha = sha256Bytes(readFileSync(await download.path()));
          assert.equal(sha, manifest.hashes[file], file);
          outcomes[file].sha256 = sha;
          await close.evaluate((node) => node.click());
        }
        for (const file of ["corrupt-draco.glb", "oversized-draco.glb", "oversized-basis.ktx2", "truncated-basis.ktx2"]) {
          const card = tile(view, file);
          await card.evaluate((node) => node.click());
          if (file.endsWith(".glb")) {
            await view.getByRole("button", { name: "Open 3D View", exact: true }).click();
            await view.getByText(/model exceeds the rendering budget|model could not be rendered|unsupported or invalid rendering data/i).waitFor();
          } else if (file !== "truncated-basis.ktx2") {
            await view.getByRole("button", { name: "Inspect", exact: true }).click();
            await view.getByText("KTX2 format or dimensions are unavailable for preview.").waitFor();
          } else {
            await view.getByText("Source unavailable", { exact: true }).last().waitFor();
          }
          assert.equal(await view.locator("section canvas").count(), 0, file);
          await close.evaluate((node) => node.click());
          assert.equal(await card.locator("[data-advanced-thumbnail]").count(), 0, file);
        }
        compressedAssets[surface] = outcomes;
      }
    }
    let advancedMilestone;
    if (!full) {
      // Navigate with detection still enabled, then verify the new document with
      // the production bundles in both detached surface layouts.
      const requestBaseline = await website.evaluate(() => fetch("/advanced-requests.json").then((r) => r.json()));
      await website.goto(`${primaryOrigin}/advanced.html`);
      await website.locator('body[data-advanced-ready="true"]').waitFor();
      advancedMilestone = {};
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        await view.bringToFront();
        const filter = (name) => view.getByRole("button", { name, exact: true });
        const performanceSession = await context.newCDPSession(view);
        await performanceSession.send("Performance.enable");
        const heap = async () => (await performanceSession.send("Performance.getMetrics")).metrics
          .find(({ name }) => name === "JSHeapUsedSize")?.value;
        const beforeThumbnailHeapBytes = await heap();
        const reset = await view.evaluate(() => {
          const c = window.__frillensRenderCounters;
          c.peak = c.active;
          return { ...c };
        });
        let encodedThumbnailBytes = 0;
        for (const [category, fixtures] of [
          ["3D", [["fixture.glb", "glb"], ["embedded-fixture.gltf", "gltf"]]],
          ["Textures", [["fixture.hdr", "hdr"], ["fixture.ktx2", "ktx2"]]],
          ["Fonts", [["fixture.woff2", "woff2"]]],
        ]) {
          const button = filter(category).and(view.locator("button:enabled"));
          await button.waitFor();
          await button.evaluate((node) => node.click());
          for (const [filename, format] of fixtures) {
            const card = tile(view, filename);
            await card.scrollIntoViewIfNeeded();
            const thumbnail = card.locator(`[data-advanced-thumbnail="${format}"]`);
            await thumbnail.waitFor();
            const image = await thumbnail.evaluate(async (element) => {
              await element.decode();
              const canvas = new OffscreenCanvas(element.naturalWidth, element.naturalHeight);
              const ctx = canvas.getContext("2d");
              ctx.drawImage(element, 0, 0);
              const values = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
              return { width: canvas.width, height: canvas.height, alpha: values.filter((v, i) => i % 4 === 3 && v > 0).length, url: element.src, bytes: (await (await fetch(element.src)).blob()).size };
            });
            assert.ok(image.bytes > 0 && image.bytes <= 128 * 1024);
            encodedThumbnailBytes += image.bytes;
            assert.equal(image.width, 192);
            assert.equal(image.height, 112);
            assert.ok(image.alpha > 0);
            if (category === "3D") assert.ok(image.alpha < 192 * 112, "model has transparent padding");
            await card.scrollIntoViewIfNeeded();
            assert.equal(await thumbnail.getAttribute("src"), image.url, "scrolling reuses the cached URL");
          }
          if (category === "3D") {
            assert.equal(await tile(view, "large-quick.glb").locator("[data-advanced-thumbnail]").count(), 0);
            assert.equal(await tile(view, "fixture.gltf").locator("[data-advanced-thumbnail]").count(), 0);
          }
          if (category === "Textures") {
            const unsupported = tile(view, "compressed.ktx2");
            await unsupported.scrollIntoViewIfNeeded();
            assert.equal(await unsupported.locator("[data-advanced-thumbnail]").count(), 0);
          }
        }
        const white = view.locator('button[data-preview-background="white"]');
        await white.evaluate((node) => node.click());
        assert.equal(await white.getAttribute("aria-pressed"), "true");
        assert.equal(await view.locator("canvas").count(), 0);
        await view.waitForFunction(() => window.__frillensRenderCounters.active === 0);
        const counters = await view.evaluate(() => ({ ...window.__frillensRenderCounters }));
        assert.equal(counters.peak, 1, "thumbnail contexts must serialize");
        assert.ok(counters.contexts - reset.contexts <= 2);
        assert.equal(counters.contexts, counters.lost);
        await delay(250);
        assert.equal(await view.evaluate(() => window.__frillensRenderCounters.raf), counters.raf);
        advancedMilestone[surface] = { contexts: counters.contexts - reset.contexts, peak: counters.peak, retainedCanvases: 0, retainedContexts: counters.active, idleFramesIn250ms: 0, encodedThumbnailBytes, beforeThumbnailHeapBytes, afterThumbnailHeapBytes: await heap() };
        await performanceSession.detach();

        const images = filter("Images");
        await images.evaluate((node) => node.click());
        // Grid validation is visibility-driven. Visit every synthetic frame.
        const frames = Object.keys(createSequenceFixture()).filter((name) => !name.includes("_340_0"));
        for (const path of frames) {
          const card = tile(view, path.split("/").at(-1));
          await card.scrollIntoViewIfNeeded();
          await card.locator('img[src^="blob:"]').waitFor();
        }
        const category = filter("Sequences").and(view.locator("button:enabled"));
        await category.waitFor();
        await category.evaluate((node) => node.click());
        await view.getByText("Partial rotation candidate", { exact: true }).first().waitFor();
        assert.equal(await view.getByRole("button", { name: /unrelated/i }).count(), 0);
        const originals = createSequenceFixture();
        const verifyCurrentDownload = async (expectedName) => {
          const [download] = await Promise.all([
            view.waitForEvent("download"),
            view.getByRole("button", { name: "Download current file", exact: true }).click(),
          ]);
          await assertDownloadName(view, download, expectedName);
          const bytes = readFileSync(await download.path());
          const expected = originals[`advanced/${expectedName}`][1];
          assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Current download is PNG");
          assert.equal(bytes.length, expected.length, `Current download length matches ${expectedName}`);
          assert.equal(sha256Bytes(bytes), sha256Bytes(expected), `Current download SHA-256 matches ${expectedName}`);
        };
        const verifySequenceZip = async (expectedNames) => {
          const [file] = await Promise.all([
            view.waitForEvent("download"),
            view.getByRole("button", { name: "Download sequence ZIP", exact: true }).evaluate((node) => node.click()),
          ]);
          const zipPath = await file.path();
          await assertDownloadName(view, file, "turn_angle-sequence.zip");
          const names = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" }).trim().split("\n");
          assert.deepEqual(names, expectedNames);
          for (const name of names) {
            const extracted = execFileSync("unzip", ["-p", zipPath, name]);
            const expected = originals[`advanced/${name}`][1];
            assert.equal(extracted.length, expected.length);
            assert.equal(sha256Bytes(extracted), sha256Bytes(expected));
          }
          return names;
        };

        const rotation = view.getByRole("button", { name: /turn_angle.*4 frames/i });
        await rotation.evaluate((node) => node.click());
        await view.getByAltText("Frame 1 / 4", { exact: true }).waitFor();
        // Current download at first frame (0°)
        await verifyCurrentDownload("turn_angle_0.png");

        await view.getByRole("button", { name: "Next frame", exact: true }).click();
        await view.getByText("Frame 2 / 4 · 90°", { exact: true }).waitFor();
        // Current download at middle frame (90°)
        await verifyCurrentDownload("turn_angle_90.png");

        const slider = view.getByRole("slider", { name: "Sequence frame" });
        await slider.press("ArrowRight");
        await view.getByText("Frame 3 / 4 · 180°", { exact: true }).waitFor();
        const preview = view.getByRole("region", { name: "Sequence frame" });
        const box = await preview.boundingBox();
        await view.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await view.mouse.down();
        await view.mouse.move(box.x + box.width / 2 - 31, box.y + box.height / 2);
        await view.mouse.up();
        await view.getByAltText("Frame 4 / 4", { exact: true }).waitFor();
        // Current download at last frame (270°)
        await verifyCurrentDownload("turn_angle_270.png");

        // Expand Frames list and verify selection independence + partial ZIPs.
        await view.locator("details > summary").click();
        const frameCheckbox = (name) => view.getByRole("checkbox", { name: new RegExp(`\\b${name.replace(".", "\\.")}$`) });
        await frameCheckbox("turn_angle_0.png").uncheck();
        await frameCheckbox("turn_angle_180.png").uncheck();
        await view.getByText("2 selected", { exact: true }).waitFor();
        // Changing archive selection did not alter the current preview (still Frame 4 / 4).
        await view.getByAltText("Frame 4 / 4", { exact: true }).waitFor();
        // Changing current preview to excluded frame (Frame 1) does not alter archive selection,
        // and Current still downloads the excluded displayed original without clearing selection.
        await view.getByRole("button", { name: "#1 · turn_angle_0.png", exact: true }).click();
        await view.getByAltText("Frame 1 / 4", { exact: true }).waitFor();
        await verifyCurrentDownload("turn_angle_0.png");
        await view.getByText("2 selected", { exact: true }).waitFor();

        // Non-contiguous partial ZIP (90°, 270°)
        await verifySequenceZip(["turn_angle_90.png", "turn_angle_270.png"]);

        // Select all, then Clear -> disables ZIP action.
        await view.getByRole("button", { name: "Select all", exact: true }).click();
        await view.getByText("4 selected", { exact: true }).waitFor();
        await view.getByRole("button", { name: "Clear", exact: true }).click();
        await view.getByText("0 selected", { exact: true }).waitFor();
        assert.equal(await view.getByRole("button", { name: "Download sequence ZIP", exact: true }).isDisabled(), true);

        // Reverse checkbox selection order (270° then 90°) must still export in numeric order.
        await frameCheckbox("turn_angle_270.png").check();
        await frameCheckbox("turn_angle_90.png").check();
        await verifySequenceZip(["turn_angle_90.png", "turn_angle_270.png"]);

        // Single selected frame ZIP.
        await frameCheckbox("turn_angle_90.png").check();
        await verifySequenceZip(["turn_angle_90.png"]);

        // Select all -> full 4-frame ZIP in numeric order.
        await view.getByRole("button", { name: "Select all", exact: true }).click();
        await view.getByText("4 selected", { exact: true }).waitFor();
        const names = await verifySequenceZip([0, 90, 180, 270].map((index) => `turn_angle_${index}.png`));
        advancedMilestone[surface].sequenceZipEntries = names.length;
        advancedMilestone[surface].sequenceCurrentVerified = true;
        advancedMilestone[surface].sequencePartialZipVerified = true;
        await view.getByRole("button", { name: "Close details", exact: true }).evaluate((node) => node.click());
        await filter("Sequences").evaluate((node) => node.click());
        await view.getByRole("searchbox").fill("no matching sequence");
        assert.equal(await filter("Sequences").isDisabled(), false);
        await view.getByRole("searchbox").fill("");
      }
      await website.locator("#add-frame").evaluate((node) => node.click());
      await popup.bringToFront();
      await popup.getByRole("button", { name: "Images", exact: true }).evaluate((node) => node.click());
      const lastFrame = tile(popup, "render_720_720_0_340_0.png");
      await lastFrame.scrollIntoViewIfNeeded();
      await lastFrame.locator('img[src^="blob:"]').waitFor();
      await popup.getByRole("button", { name: "Sequences", exact: true }).evaluate((node) => node.click());
      await popup.getByText(/PNG · 72 × 72 · 18 frames/).waitFor();
      const requestTotals = await website.evaluate(() => fetch("/advanced-requests.json").then((r) => r.json()));
      const requests = Object.fromEntries(Object.entries(requestTotals)
        .map(([name, count]) => [name, count - (requestBaseline[name] ?? 0)]));
      assert.equal(requests["/large-quick.glb"], 1, "oversized model is only fetched by the fixture page");
      assert.equal(requests["/compressed.ktx2"], 3, "unsupported KTX2 is attempted once per view");
      advancedMilestone.fixtureRequests = requests;
      await popup.getByRole("button", { name: /render_720_720_0.*18 frames/i }).evaluate((node) => node.click());
      await popup.getByAltText("Frame 1 / 18", { exact: true }).waitFor();
      await website.goto(`${primaryOrigin}/advanced-empty.html`);
      for (const view of [popup, sidePanel]) {
        await view.getByRole("button", { name: "Sequences", exact: true }).and(view.locator("button:disabled")).waitFor();
        assert.equal(await view.getByRole("button", { name: "All", exact: true }).getAttribute("aria-pressed"), "true");
        assert.equal(await view.getByRole("region", { name: "Sequence frame" }).count(), 0);
      }
      for (const modelFile of ["cdn-quantized.glb", "cdn-transmission.glb"]) {
        const cdnUrl = `${manifest.secondaryOrigin}/${modelFile}`;
        const timing = await website.evaluate(async (url) => {
          const response = await fetch(url);
          await response.arrayBuffer();
          return performance.getEntriesByName(url).at(-1)?.decodedBodySize;
        }, cdnUrl);
        assert.equal(timing, 0, "CDN fixture withholds timing size");
        const cdnResults = {};
        for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
          await view.bringToFront();
          await view.getByRole("button", { name: "3D", exact: true }).and(view.locator("button:enabled")).click();
          const card = tile(view, modelFile);
          await card.scrollIntoViewIfNeeded();
          const thumbnail = card.locator('[data-advanced-thumbnail="glb"]');
          await thumbnail.waitFor({ timeout: 20_000 });
          const thumbnailPixels = await thumbnail.evaluate(async (img) => {
            await img.decode();
            const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
            const context = canvas.getContext("2d");
            context.drawImage(img, 0, 0);
            return context.getImageData(0, 0, canvas.width, canvas.height).data
              .filter((value, i) => i % 4 === 3 && value > 0).length;
          });
          assert.ok(thumbnailPixels > 100, "CDN quantized thumbnail renders");
          const rendered = await renderModel(view, modelFile);
          await view.bringToFront();
          const [file] = await Promise.all([
            view.waitForEvent("download"),
            view.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
          ]);
          assert.equal(sha256Bytes(readFileSync(await file.path())), manifest.hashes[modelFile]);
          await view.getByRole("button", { name: "Close details", exact: true }).evaluate((node) => node.click());
          cdnResults[surface] = { thumbnailPixels, ...rendered, originalVerified: true };
        }
        advancedMilestone[modelFile === "cdn-quantized.glb" ? "cdnQuantized" : "cdnTransmission"] = cdnResults;
      }
      await website.goto(`${primaryOrigin}/sequence-file.html`);
      await tile(sidePanel, "ordered_8.png").waitFor();
      for (const view of [popup, sidePanel]) {
        await view.getByRole("button", { name: "Images", exact: true }).and(view.locator("button:enabled")).click();
        for (let i = 1; i <= 8; i++) {
          const frame = tile(view, `ordered_${i}.png`);
          await frame.scrollIntoViewIfNeeded();
          await frame.locator('img[src^="blob:"]').waitFor();
        }
      }
      // A visible Popup with the API exposed can still get a Chrome context
      // rejection. Use the existing forced-context handoff branch.
      await worker.evaluate((windowId) => chrome.sidePanel.close({ windowId }).catch(() => {}), websiteWindow);
      await popup.evaluate(() => {
        Object.defineProperty(window, "showSaveFilePicker", {
          configurable: true,
          value: async () => { throw new DOMException("fixture picker context", "SecurityError"); },
        });
        // The detached test has one designated Side Panel consumer. Native
        // panel opening is checked independently against the production manifest.
        chrome.sidePanel.open = async () => {};
      });
      const archiveOriginals = createSequenceArchiveFixture();
      await popup.getByRole("button", { name: "Sequences", exact: true }).click();
      await popup.getByRole("button", { name: /ordered.*8 frames/i }).click();

      // 1. Partial sequence ZIP handoff (non-contiguous 6-of-8 subset > 25 MiB: exclude ordered_3 & ordered_6).
      const expectedPartial = [1, 2, 4, 5, 7, 8].map((i) => `ordered_${i}.png`);
      await popup.locator("details > summary").click();
      for (const excluded of ["ordered_3.png", "ordered_6.png"]) {
        await popup.getByRole("checkbox", { name: new RegExp(`\\b${excluded.replace(".", "\\.")}$`) }).uncheck();
      }
      await popup.getByText("6 selected", { exact: true }).waitFor();
      await popup.getByRole("button", { name: "Download sequence ZIP", exact: true }).click();
      const partialHandoff = popup.getByRole("dialog", { name: "Continue in Side Panel?" });
      await partialHandoff.waitFor();
      const beforePartialHandoff = await sidePanel.evaluate(() => window.__frillensDownloadNames.length);
      await partialHandoff.getByRole("button", { name: /open side panel/i }).and(partialHandoff.locator("button:enabled")).evaluate((node) => node.click());
      await sidePanel.getByText("Selection restored. Use the action below to continue.", { exact: true }).waitFor();
      await sidePanel.getByRole("button", { name: "Download sequence ZIP", exact: true }).waitFor();
      // Confirm no export begins automatically and exactly the 6 selected members are restored.
      assert.equal(await sidePanel.evaluate(() => window.__frillensDownloadNames.length), beforePartialHandoff);
      await sidePanel.getByText("6 selected", { exact: true }).waitFor();
      await sidePanel.locator("details > summary").click();
      for (const included of expectedPartial) {
        assert.equal(await sidePanel.getByRole("checkbox", { name: new RegExp(`\\b${included.replace(".", "\\.")}$`) }).isChecked(), true);
      }
      for (const excluded of ["ordered_3.png", "ordered_6.png"]) {
        assert.equal(await sidePanel.getByRole("checkbox", { name: new RegExp(`\\b${excluded.replace(".", "\\.")}$`) }).count(), 0);
      }
      await sidePanel.evaluate(() => Object.defineProperty(window, "showSaveFilePicker", {
        configurable: true,
        value: async ({ suggestedName }) => {
          window.__frillensTestFileName = suggestedName;
          return (await navigator.storage.getDirectory()).getFileHandle(suggestedName, { create: true });
        },
      }));
      await sidePanel.getByRole("button", { name: "Download sequence ZIP", exact: true }).click();
      await sidePanel.getByText("ZIPs: 1 · Completed: 6 · Skipped: 0", { exact: true }).waitFor();
      const partialZip = await sidePanel.evaluate(async () => {
        const name = window.__frillensTestFileName;
        const root = await navigator.storage.getDirectory();
        const file = await (await root.getFileHandle(name)).getFile();
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        const dv = new DataView(buf);
        const header = dv.getUint32(0, true);
        const decoder = new TextDecoder();
        const hex = (ab) => Array.from(new Uint8Array(ab), (b) => b.toString(16).padStart(2, "0")).join("");
        // Locate End of Central Directory (0x06054b50)
        let eocd = bytes.length - 22;
        while (eocd >= 0 && dv.getUint32(eocd, true) !== 0x06054b50) eocd--;
        const cdCount = dv.getUint16(eocd + 10, true);
        let cdOffset = dv.getUint32(eocd + 16, true);
        const entries = [];
        for (let i = 0; i < cdCount; i++) {
          const method = dv.getUint16(cdOffset + 10, true);
          const compSize = dv.getUint32(cdOffset + 20, true);
          const nameLen = dv.getUint16(cdOffset + 28, true);
          const extraLen = dv.getUint16(cdOffset + 30, true);
          const commentLen = dv.getUint16(cdOffset + 32, true);
          const localOffset = dv.getUint32(cdOffset + 42, true);
          const entryName = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
          const localNameLen = dv.getUint16(localOffset + 26, true);
          const localExtraLen = dv.getUint16(localOffset + 28, true);
          const dataStart = localOffset + 30 + localNameLen + localExtraLen;
          const compressed = bytes.subarray(dataStart, dataStart + compSize);
          let payload;
          if (method === 0) {
            payload = compressed;
          } else {
            const ds = new DecompressionStream("deflate-raw");
            const writer = ds.writable.getWriter();
            writer.write(compressed);
            writer.close();
            payload = new Uint8Array(await new Response(ds.readable).arrayBuffer());
          }
          const sha256 = hex(await crypto.subtle.digest("SHA-256", payload));
          entries.push({ name: entryName, length: payload.length, sha256 });
          cdOffset += 46 + nameLen + extraLen + commentLen;
        }
        await root.removeEntry(name);
        return { name, size: file.size, header, entries };
      });
      assert.equal(partialZip.name, "ordered-sequence.zip");
      assert.equal(partialZip.header, 0x04034b50);
      assert.ok(partialZip.size > 25 * 1024 * 1024);
      const partialNames = partialZip.entries.map((entry) => entry.name);
      assert.deepEqual(partialNames, expectedPartial);
      for (const entry of partialZip.entries) {
        const expected = archiveOriginals[`sequence-file/${entry.name}`][1];
        assert.equal(entry.length, expected.length);
        assert.equal(entry.sha256, sha256Bytes(expected));
      }

      // 2. Stale sequence handoff rejection after navigation.
      await popup.getByRole("button", { name: "Select all", exact: true }).click();
      await popup.getByText("8 selected", { exact: true }).waitFor();
      await popup.getByRole("button", { name: "Download sequence ZIP", exact: true }).click();
      const sequenceHandoff = popup.getByRole("dialog", { name: "Continue in Side Panel?" });
      await sequenceHandoff.waitFor();
      await website.goto(`${primaryOrigin}/advanced-empty.html`);
      await sidePanel.getByRole("button", { name: "Sequences", exact: true }).and(sidePanel.locator("button:disabled")).waitFor();
      assert.equal(await sidePanel.getByRole("button", { name: "Download sequence ZIP", exact: true }).count(), 0);
      advancedMilestone.sequenceHandoff = {
        freshAction: true,
        partialEntries: partialNames,
        staleRejected: true,
        fileBackedZip: { name: partialZip.name, size: partialZip.size, header: partialZip.header, entries: partialNames.length },
      };

      await popupSwitch.evaluate((node) => node.click());
      await popup.getByRole("searchbox").waitFor({ state: "detached" });
      await sidePanel.getByRole("searchbox").waitFor({ state: "detached" });
      assert.equal(await popup.locator("[data-advanced-thumbnail]").count(), 0);
      assert.equal(await sidePanel.locator("[data-advanced-thumbnail]").count(), 0);
    }
    assert.deepEqual(errors.flat(), [], "Packaged Quick surfaces must not throw");
    return { startupMs, discoveryMs, viewers, details, handoff, sharedOriginalDownload, sampleExports, localAssets, rasterExports, compressedAssets, advancedMilestone,
      bridgeMessages: bridgeMessages?.map(({ platformLookups, messages }) => ({ platformLookups, messages: [...new Set(messages)] })),
      loopbackGrant: true };
  } finally {
    await context?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const packagedManifest = JSON.parse(readFileSync(resolve(EXTENSION_DIR, "manifest.json"), "utf8"));
  assert.equal(packagedManifest.devtools_page, full ? "devtools.html" : undefined);
  const servers = await startFixtureServers({ primaryPort: 4188, secondaryPort: 4189 });
  try {
    const browser = await chromium.launch({ headless: true });
    let directReport;
    try {
      directReport = await verifyDirectBrowserFixtures(
        browser,
        servers.primaryOrigin,
        servers.manifest,
      );
    } finally {
      await browser.close();
    }

    const extensionReport = full
      ? await verifyExtensionRuntime(servers.primaryOrigin, servers.manifest)
      : null;

    const nativeQuick = full ? null : await verifyNativeQuickViews(
      EXTENSION_DIR, servers.primaryOrigin, servers.secondaryOrigin,
    );
    const quickViews = await verifyQuickViews(servers.primaryOrigin, servers.manifest, directReport);

    const evidence = {
      profile: profile.name,
      timestamp: new Date().toISOString(),
      os: `${process.platform} (${process.arch})`,
      directBrowser: directReport,
      extensionRuntime: extensionReport,
      nativeQuick,
      quickViews,
      note: "Detailed asset tests use detached extension pages. Native surface checks use a real toolbar Popup and docked Side Panel. OS prompts and pickers require manual acceptance.",
    };
    writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
    console.log("CHROMIUM E2E VERIFICATION PASSED:", EVIDENCE_PATH);
  } finally {
    await servers.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
