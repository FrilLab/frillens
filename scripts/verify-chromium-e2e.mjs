import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { buildProfile } from "../config/build-profile.ts";
import { startFixtureServers } from "./asset-fixture.mjs";
import { QaEvidenceRecorder } from "./e2e/evidence.mjs";
import { assertDownloadName, runScenario, sha256Bytes, verifyMeshVisibility } from "./e2e/harness.mjs";
import { verifyColorPalette } from "./e2e/scenarios/color-palette.mjs";
import { verifyDirectBrowserFixtures } from "./e2e/scenarios/direct-fixtures.mjs";
import { verifyNativeQuickViews } from "./verify-quick-native.mjs";
import { createFixtureAssets, createSequenceArchiveFixture, createSequenceFixture, makeLargeFixtureGlb, makeMeshoptFixtureGlb } from "./fixtures/assets.mjs";

const profile = buildProfile(process.argv[2]);
const full = false;
const EXTENSION_DIR = resolve(profile.outDir, "chrome-mv3");
const EVIDENCE_PATH = resolve(profile.outDir, "chromium-evidence.json");
const ARTIFACT_DIR = resolve(profile.outDir, "e2e-artifacts");
const QA_ARTIFACTS_DIR = process.env.QA_ARTIFACTS_DIR
  ? resolve(process.env.QA_ARTIFACTS_DIR)
  : resolve(profile.outDir, "qa-artifacts");
mkdirSync(ARTIFACT_DIR, { recursive: true });

async function verifyQuickViews(primaryOrigin, manifest, directReport, recorder) {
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
  const diagnosticViews = [];
  let website;
  const requests = [];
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
    website = context.pages()[0];
    website.on("response", (response) => {
      const { origin, pathname } = new URL(response.url());
      requests.push({ url: origin + pathname, status: response.status() });
      if (requests.length > 100) requests.shift();
    });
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
    diagnosticViews.push(["popup", popup, errors[0]], ["sidepanel", sidePanel, errors[1]]);
    for (const [, view, viewErrors] of diagnosticViews) {
      view.on("console", (entry) => {
        if (entry.type() === "error" && viewErrors.length < 30) {
          // Record separately from JS exceptions used by the assertion.
          requests.push({ consoleError: entry.text().slice(0, 400) });
          if (requests.length > 100) requests.shift();
        }
      });
    }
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
    // These are ordinary extension tabs standing in for the two surfaces.
    // Do not open a third, native Side Panel that can consume the same
    // one-time handoff before the designated receiver does. Native opening
    // and docking are exercised separately by verifyNativeQuickViews.
    for (const view of [popup, sidePanel]) {
      await view.evaluate(() => {
        const trace = [];
        let sequence = 0;
        window.__frillensHandoffTrace = trace;
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (message, ...args) => {
          const result = send(message, ...args);
          if (message?.type !== "frillens-quick-handoff" || !result?.then) return result;
          const record = { sequence: ++sequence, action: message.action, outcome: "pending" };
          trace.push(record);
          if (trace.length > 16) trace.shift();
          return result.then((response) => {
            record.outcome = response === true ? "offered" : response?.sources ? "consumed" : "empty";
            if (response?.sources) record.sourceCount = response.sources.length;
            return response;
          }, (error) => {
            record.outcome = "rejected";
            throw error;
          });
        };
      });
    }
    await popup.evaluate(() => {
      chrome.sidePanel.open = async () => {};
    });
    async function assertDetachedReceiver() {
      const nativePanels = await worker.evaluate(async () =>
        (await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] })).length,
      );
      assert.equal(nativePanels, 0, "Detached handoff must have no competing native Side Panel");
    }
    async function waitForRestoredHandoff(expectedSourceCount, open) {
      await assertDetachedReceiver();
      const before = await Promise.all([popup, sidePanel].map((view) =>
        view.evaluate(() => window.__frillensHandoffTrace.at(-1)?.sequence ?? 0),
      ));
      await open.evaluate((node) => node.click());
      await sidePanel.bringToFront();
      try {
        await popup.waitForFunction((start) =>
          window.__frillensHandoffTrace.some((entry) => entry.sequence > start && entry.action === "offer" && entry.outcome === "offered"),
          before[0],
        );
        await sidePanel.getByText("Selection restored. Use the action below to continue.", { exact: true }).waitFor();
        const consumed = await sidePanel.evaluate((start) =>
          window.__frillensHandoffTrace.filter((entry) => entry.sequence > start && entry.action === "consume" && entry.outcome === "consumed"),
          before[1],
        );
        assert.deepEqual(consumed.map((entry) => entry.sourceCount), [expectedSourceCount], "Exactly one intended handoff must be consumed");
        await assertDetachedReceiver();
      } catch (error) {
        const diagnostics = await Promise.all([popup, sidePanel].map((view) =>
          view.evaluate(() => ({
            trace: window.__frillensHandoffTrace,
            statuses: [...document.querySelectorAll('[role="status"]')].map((node) => node.textContent),
          })),
        ));
        console.error("Detached handoff diagnostics:", JSON.stringify(diagnostics));
        throw error;
      }
    }

    const popupSwitch = popup.getByRole("switch");
    const panelSwitch = sidePanel.getByRole("switch");
    await popupSwitch.evaluate((node) => node.click());
    await sidePanel.getByRole("searchbox").waitFor();
    assert.equal(await panelSwitch.getAttribute("aria-checked"), "true");

    // Wait for the public controls, never turn detection back ON to hide a
    // regression. Include trusted intent and both surfaces in failure logs.
    async function waitForDetection(stage) {
      try {
        for (const view of [popup, sidePanel]) {
          await view.getByRole("switch").and(view.locator('button[aria-checked="true"]:enabled')).waitFor();
          await view.getByRole("searchbox").waitFor();
        }
      } catch (error) {
        const state = await worker.evaluate(async (windowId) => {
          const [tab] = await chrome.tabs.query({ windowId, active: true });
          const key = `quick-detection:${tab?.id}`;
          return {
            tab: { id: tab?.id, url: tab?.url, pendingUrl: tab?.pendingUrl, status: tab?.status },
            intent: (await chrome.storage.session.get(key))[key] ?? null,
          };
        }, websiteWindow).catch((diagnosticError) => ({ diagnosticError: String(diagnosticError) }));
        const surfaces = await Promise.all([popup, sidePanel].map((view) =>
          view.locator("body").innerText({ timeout: 1000 }).catch(String),
        ));
        console.error("Detection lifecycle diagnostics:", JSON.stringify({ stage, state, surfaces: surfaces.map((body) => body.slice(0, 2000)) }));
        throw error;
      }
    }

    const beginDiscovery = performance.now();
    await website.evaluate(async () => {
      const img = new Image();
      img.src = "/rgb.png?phase4-late";
      document.body.append(img);
      await img.decode();
      await fetch("/fixture.glb?phase4-late").then((response) => response.arrayBuffer());
    });
    const tile = (page, name) => {
      const localIdentity = name.match(/^(?:data|blob)-\d+/)?.[0];
      const exact = `li > button[data-source-name=${JSON.stringify(name)}]`;
      const selector = localIdentity
        ? `${exact}, li > button[data-source-name^=${JSON.stringify(`${localIdentity}.`)}]`
        : exact;
      return page.locator(selector).first();
    };
    async function setSafe(view, enabled) {
      const safe = view.getByRole("button", { name: "Safe", exact: true });
      await safe.waitFor();
      if (await safe.getAttribute("aria-pressed") !== String(enabled))
        await safe.evaluate((node) => node.click());
      await safe.and(view.locator(`button[aria-pressed="${enabled}"]`)).waitFor();
    }
    for (const view of [popup, sidePanel]) {
      const safe = view.getByRole("button", { name: "Safe", exact: true });
      await safe.waitFor();
      assert.equal(await safe.getAttribute("aria-pressed"), "true");
      await tile(view, "fixture.png").waitFor();
      const model = tile(view, "fixture.glb");
      await model.waitFor();
      await model.locator("..").getByText("Structural", { exact: true }).waitFor();
      assert.equal(await model.locator("..").getByRole("checkbox").isDisabled(), true, "Structural models cannot enter Safe batch export");
      await model.evaluate((node) => node.click());
      await view.getByRole("button", { name: "Open 3D View", exact: true }).waitFor();
      assert.equal(await view.getByRole("button", { name: "Download", exact: true }).isDisabled(), true);
      await view.getByRole("button", { name: "Close details", exact: true }).evaluate((node) => node.click());
      await setSafe(view, false);
      await model.waitFor();
    }
    await website.evaluate(async () => {
      for (const path of ["/text-model.gltf", "/invalid-text-model.gltf"]) {
        const response = await fetch(path);
        await response.arrayBuffer();
      }
    });
    for (const view of [popup, sidePanel]) {
      const valid = tile(view, "text-model.gltf");
      const invalid = tile(view, "invalid-text-model.gltf");
      await valid.locator("..").getByText(/GLTF · 1 tris/).waitFor();
      await invalid.locator("..").getByText("Unsafe", { exact: true }).waitFor();
      await setSafe(view, true);
      await invalid.waitFor({ state: "detached" });
      await setSafe(view, false);
    }
    const discoveryMs = performance.now() - beginDiscovery;
    assert.equal(await popup.getByRole("checkbox", { name: /rgb.png/i }).count(),
      await sidePanel.getByRole("checkbox", { name: /rgb.png/i }).count());

    async function renderModel(view, file) {
      await view.evaluate(() => {
        window.__modelProgress?.observer.disconnect();
        const values = [];
        const observer = new MutationObserver(() => {
          const bar = document.querySelector('[role="progressbar"][aria-valuemax="100"]');
          const value = bar && Number(bar.getAttribute("aria-valuenow"));
          if (bar && values.at(-1) !== value) values.push(value);
        });
        observer.observe(document.body, { attributes: true, childList: true, subtree: true });
        window.__modelProgress = { observer, values };
      });
      await tile(view, file).evaluate((node) => node.click());
      const start = performance.now();
      const open = view.getByRole("button", { name: "Open 3D View", exact: true });
      const shown = view.getByRole("button", { name: "Close 3D View", exact: true });
      // A large model read for the first time opens by itself once it is ready.
      await open.or(shown).first().waitFor({ timeout: 20_000 });
      if (await open.count()) {
        assert.equal(await open.getAttribute("aria-expanded"), "false");
        assert.ok(await open.evaluate((node) => Math.abs(node.getBoundingClientRect().width - node.parentElement.clientWidth) <= 1), "3D action spans the detail content width");
        await open.evaluate((node) => node.click());
      }
      const close = view.getByRole("button", { name: "Close 3D View", exact: true });
      await close.waitFor();
      assert.equal(await close.getAttribute("aria-expanded"), "true");
      const fit = view.getByRole("button", { name: "Fit view", exact: true });
      await fit.waitFor({ timeout: 20_000 });
      const progress = await view.evaluate(() => window.__modelProgress.values);
      assert.ok(progress.length > 0, `${file} should report its load progress`);
      assert.deepEqual(progress, progress.toSorted((a, b) => a - b), `${file} progress only moves forward`);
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
      return { pixels, ms, progress };
    }
    const viewers = {};
    for (const [name, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
      viewers[name] = await renderModel(view, "fixture.glb");
      await view.getByRole("slider", { name: "Animation timeline" }).waitFor();
      await view.bringToFront();
      const wireframeBtn = view.getByRole("button", { name: "Wireframe", exact: true });
      const gridBtn = view.getByRole("button", { name: "Grid", exact: true });
      const playBtn = view.getByRole("button", { name: "Play", exact: true });
      const restartBtn = view.getByRole("button", { name: "Restart", exact: true });
      const loopBtn = view.getByRole("button", { name: "Loop", exact: true });
      assert.equal(await wireframeBtn.getAttribute("aria-pressed"), "false");
      await wireframeBtn.click();
      assert.equal(await wireframeBtn.getAttribute("aria-pressed"), "true");
      await wireframeBtn.click();
      assert.equal(await wireframeBtn.getAttribute("aria-pressed"), "false");
      assert.equal(await gridBtn.getAttribute("aria-pressed"), "false");
      await gridBtn.click();
      assert.equal(await gridBtn.getAttribute("aria-pressed"), "true");
      await gridBtn.click();
      assert.equal(await gridBtn.getAttribute("aria-pressed"), "false");
      await playBtn.click();
      const pauseBtn = view.getByRole("button", { name: "Pause", exact: true });
      await pauseBtn.waitFor();
      assert.equal(await pauseBtn.getAttribute("aria-pressed"), "true");
      await pauseBtn.click();
      await view.getByRole("button", { name: "Play", exact: true }).waitFor();
      await restartBtn.click();
      assert.equal(await loopBtn.getAttribute("aria-pressed"), "true");
      await loopBtn.click();
      assert.equal(await loopBtn.getAttribute("aria-pressed"), "false");
      await loopBtn.click();
      assert.equal(await loopBtn.getAttribute("aria-pressed"), "true");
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
      await help.focus();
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
      const animatedFilter = popup.getByRole("button", { name: "GIFs", exact: true });
      const allFilter = popup.getByRole("button", { name: "All", exact: true });
      await animatedFilter.evaluate((node) => node.click());
      for (const file of ["fixture.gif", "animated.webp", "animated.apng", "animated.avif"])
        await tile(popup, file).waitFor();
      await popup.bringToFront();
      const gifCard = tile(popup, "fixture.gif");
      await gifCard.scrollIntoViewIfNeeded();
      const gifMotion = gifCard.locator('img[data-motion-thumbnail="gif"]');
      await gifMotion.waitFor();
      assert.equal(await gifMotion.evaluate(async (img) => (await (await fetch(img.src)).blob()).type), "image/gif");
      await popup.emulateMedia({ reducedMotion: "reduce" });
      await gifMotion.waitFor({ state: "detached" });
      assert.equal(await gifCard.locator("img").evaluate(async (img) => (await (await fetch(img.src)).blob()).type), "image/png");
      await popup.emulateMedia({ reducedMotion: "no-preference" });
      await gifMotion.waitFor();
      for (const file of ["animated.webp", "animated.apng", "animated.avif"])
        assert.equal(await tile(popup, file).locator("[data-motion-thumbnail]").count(), 0, file);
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
      assert.equal(await safe.getAttribute("aria-pressed"), "false");
      await setSafe(popup, true);
      const excludedModel = tile(popup, "fixture.glb");
      await excludedModel.locator("..").getByText("Structural", { exact: true }).waitFor();
      assert.equal(await excludedModel.locator("..").getByRole("checkbox").isDisabled(), true);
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
      assert.deepEqual(execFileSync("unzip", ["-Z1", archivePath], { encoding: "utf8" }).trim().split("\n").sort(),
        ["fixture.png", "rgb.png"]);
      for (const name of ["fixture.png", "rgb.png"]) {
        assert.equal(sha256Bytes(execFileSync("unzip", ["-p", archivePath, name])), manifest.hashes[name]);
      }
      sampleExports = { individual: "fixture.png", archive: ["fixture.png", "rgb.png"] };
      await setSafe(popup, false);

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
    await waitForDetection("shared OFF/ON transition");

    let localAssets;
    if (!full) {
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/local-assets.html`);
      await waitForDetection("/local-assets.html");
      localAssets = {};
      let staleName;
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        const close = view.getByRole("button", { name: "Close details", exact: true });
        const listed = view.locator("li > button span[title]").filter({ hasText: /^(?:data|blob)-\d+(?:\.[a-z]+)?$/ });
        await listed.nth(14).waitFor();
        const names = (await listed.allTextContents())
          .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
        assert.equal(names.length, 15, "Foreign-origin Blob models are omitted");
        assert.equal(names.filter((name) => /^blob-\d+(?:\.[a-z]+)?$/.test(name)).length, 10,
          "All observed same-document Blob assets remain listed");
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
        await setSafe(view, false);
        for (const name of names.slice(12, 14)) {
          await tile(view, name).evaluate((node) => node.click());
          await view.getByText(/^(Source unavailable|Export restricted)$/i).last().waitFor();
          assert.equal(await view.getByRole("img", { name: "Preview", exact: true }).count(), 0);
          assert.equal(await view.getByRole("button", { name: /^(Open|Close) 3D View$/ }).count(), 0);
          await close.evaluate((node) => node.click());
        }
        localAssets[surface] = outputs;
      }
      const staleSource = await website.evaluate(() => window.staleModelUrl);
      const staleBlobSource = staleSource.replace(/^blob:/, "");
      const staleReadsBeforeRemoval = requests.filter((entry) =>
        typeof entry.url === "string" && entry.url.includes(staleBlobSource),
      ).length;
      assert.ok(staleReadsBeforeRemoval > 0, "Automatic verification reads the observed model while its DOM reference exists");
      await website.evaluate(() => window.removeLocalModelReference());
      await renderModel(popup, staleName);
      await popup.getByRole("button", { name: "Close 3D View", exact: true }).evaluate((node) => node.click());
      await popup.getByRole("button", { name: "Close details", exact: true }).evaluate((node) => node.click());
      const staleReadsAfterRemoval = requests.filter((entry) =>
        typeof entry.url === "string" && entry.url.includes(staleBlobSource),
      ).length;
      assert.equal(staleReadsAfterRemoval, staleReadsBeforeRemoval,
        "Removing an observed Blob reference reuses its bounded local inspection cache without rereading the URL");
      localAssets.removedReferenceUsesCachedInspection = true;
    }
    let rasterExports;
    if (!full) {
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/`);
      await waitForDetection("raster fixture");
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

        await tile(view, "large-exif.jpg").evaluate((node) => node.click());
        await view.getByRole("button", { name: "Export", exact: true }).click();
        await dialog.waitFor();
        assert.equal(await width.inputValue(), "8");
        assert.equal(await height.inputValue(), "12");
        const [largeJpegExport] = await Promise.all([
          view.waitForEvent("download"),
          exportButton.click(),
        ]);
        await assertDownloadName(view, largeJpegExport, "large-exif-8x12.png");
        const largeJpegPng = readFileSync(await largeJpegExport.path());
        assert.equal(largeJpegPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        assert.deepEqual([largeJpegPng.readUInt32BE(16), largeJpegPng.readUInt32BE(20)], [8, 12]);
        await dialog.getByText("Export complete.", { exact: true }).waitFor();
        await view.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        results.largeExifJpegPng = sha256Bytes(largeJpegPng);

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
      await waitForDetection("/compressed.html");
      await website.locator('body[data-compressed-ready="true"]').waitFor({ state: "attached" });
      compressedAssets = {};
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        const outcomes = {};
        const close = view.getByRole("button", { name: "Close details", exact: true });
        await view.bringToFront();
        // The last two are declared by a viewer in a shadow root, never fetched by the page.
        for (const file of ["draco.glb", "draco.gltf", "draco-basis.glb", "etc1s.ktx2", "uastc.ktx2", "fixture.glb", "fixture.hdr"]) {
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
        await setSafe(view, true);
        for (const file of ["etc1s.ktx2", "uastc.ktx2"]) {
          await tile(view, file).waitFor();
        }
        await setSafe(view, false);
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
        for (const file of ["corrupt-draco.glb", "oversized-draco.glb", "oversized-basis.ktx2"]) {
          const card = tile(view, file);
          await card.evaluate((node) => node.click());
          if (file.endsWith(".glb")) {
            await view.getByRole("button", { name: "Open 3D View", exact: true }).click();
            await view.getByText(/model exceeds the rendering budget|model could not be rendered|unsupported or invalid rendering data/i).waitFor();
          } else {
            await view.getByRole("button", { name: "Inspect", exact: true }).click();
            await view.getByText("KTX2 format or dimensions are unavailable for preview.").waitFor();
          }
          assert.equal(await view.locator("section canvas").count(), 0, file);
          await close.evaluate((node) => node.click());
          assert.equal(await card.locator("[data-advanced-thumbnail]").count(), 0, file);
        }
        await setSafe(view, false);
        // Truncated KTX2 data can already be classified as unsafe during
        // automatic thumbnail inspection. Inspect its diagnostic with Safe off.
        const truncated = tile(view, "truncated-basis.ktx2");
        await truncated.evaluate((node) => node.click());
        await view.getByText("Invalid SVG", { exact: true }).last().waitFor();
        assert.equal(await view.locator("section canvas").count(), 0);
        assert.equal(await view.getByRole("button", { name: "Download original (unverified)", exact: true }).count(), 0);
        await close.evaluate((node) => node.click());
        await truncated.locator("..").getByText("Unsafe", { exact: true }).waitFor();
        assert.equal(await truncated.locator("[data-advanced-thumbnail]").count(), 0);
        await setSafe(view, true);
        await truncated.waitFor({ state: "detached" });
        await tile(view, "draco.glb").waitFor({ state: "detached" });
        await setSafe(view, false);
        compressedAssets[surface] = outcomes;
      }
    }
    let advancedMilestone;
    if (!full) {
      // Navigate with detection still enabled, then verify the new document with
      // the production bundles in both detached surface layouts.
      // Start the measurement before navigation or any thumbnail can render.
      // Hide existing cards first so the previous fixture cannot pollute the
      // new document's WebGL peak or creation count.
      const measurements = new Map();
      for (const view of [popup, sidePanel]) {
        await view.getByRole("searchbox").fill("frillens-no-matching-fixture");
        await view.waitForFunction(() => window.__frillensRenderCounters.active === 0);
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
        measurements.set(view, { performanceSession, heap, beforeThumbnailHeapBytes, reset });
      }
      const requestBaseline = await website.evaluate(() => fetch("/advanced-requests.json").then((r) => r.json()));
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/advanced.html?defer-large=1`);
      await waitForDetection("/advanced.html");
      await website.locator('body[data-advanced-ready="true"]').waitFor();
      advancedMilestone = {};

      // Isolate the large non-Range fixture before measuring acquisition.
      // Otherwise the initial All grid or a preceding category can begin an
      // automatic request which is legitimately cancelled on the next filter.
      // Keep detection ON throughout navigation and use the real public UI.
      const largeName = "large-quick.glb";
      for (const view of [popup, sidePanel]) {
        await view.bringToFront();
        await view.getByRole("searchbox").fill("frillens-no-matching-fixture");
        const modelFilter = view.getByRole("button", { name: "3D", exact: true });
        await modelFilter.and(view.locator("button:enabled")).waitFor();
        await modelFilter.click();
        assert.equal(await tile(view, largeName).count(), 0, "large source not observed yet");
      }
      await website.evaluate(async () => {
        await (await fetch("/large-quick.glb?advanced")).arrayBuffer();
      });
      const largeThumbnailUrls = [];
      for (const view of [popup, sidePanel]) {
        await view.bringToFront();
        await view.getByRole("searchbox").fill(largeName);
        const card = tile(view, largeName);
        await card.scrollIntoViewIfNeeded();
        const thumb = card.locator('img[data-advanced-thumbnail="glb"]');
        try {
          await thumb.waitFor();
          await thumb.evaluate((img) => img.decode());
        } catch (error) {
          console.error("Large GLB thumbnail diagnostics:", JSON.stringify({
            surface: view === popup ? "popup" : "sidepanel",
            card: await card.locator("..").innerText({ timeout: 1000 }).catch(String),
            requests: await (await fetch(`${primaryOrigin}/advanced-requests.json`)).json(),
          }));
          throw error;
        }
        largeThumbnailUrls.push(await thumb.getAttribute("src"));
      }
      const completedLargeRequests = (await website.evaluate(() => fetch("/advanced-requests.json").then((r) => r.json())))[`/${largeName}`];
      assert.ok(completedLargeRequests - (requestBaseline[`/${largeName}`] ?? 0) >= 7 &&
        completedLargeRequests - (requestBaseline[`/${largeName}`] ?? 0) <= 9,
        `isolated non-Range GLB acquisition budget: got ${completedLargeRequests - (requestBaseline[`/${largeName}`] ?? 0)}`);
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        await view.bringToFront();
        const filter = (name) => view.getByRole("button", { name, exact: true });
        const { performanceSession, heap, beforeThumbnailHeapBytes, reset } = measurements.get(view);
        await view.getByRole("searchbox").fill("");
        let encodedThumbnailBytes = 0;
        for (const [category, fixtures] of [
          ["3D", [["fixture.glb", "glb"], ["embedded-fixture.gltf", "gltf"], ["six-mib.glb", "glb"], ["twenty-mib-range.glb", "glb"], ["large-quick.glb", "glb"]]],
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
              let chromatic = 0;
              for (let i = 0; i < values.length; i += 4) {
                if (values[i + 3] < 240) continue;
                const rgb = [values[i], values[i + 1], values[i + 2]];
                if (Math.max(...rgb) - Math.min(...rgb) > 24) chromatic++;
              }
              return { width: canvas.width, height: canvas.height, alpha: values.filter((v, i) => i % 4 === 3 && v > 0).length, chromatic, url: element.src, bytes: (await (await fetch(element.src)).blob()).size };
            });
            assert.ok(image.bytes > 0 && image.bytes <= 128 * 1024);
            encodedThumbnailBytes += image.bytes;
            assert.equal(image.width, 192);
            assert.equal(image.height, 112);
            assert.ok(image.alpha > 0);
            if (category === "3D") assert.ok(image.alpha < 192 * 112, "model has transparent padding");
            if (filename === "fixture.glb") assert.ok(image.chromatic > 40, "textured fixture preserves color in its static PNG");
            await card.scrollIntoViewIfNeeded();
            assert.equal(await thumbnail.getAttribute("src"), image.url, "scrolling reuses the cached URL");
            if (filename === largeName) {
              assert.equal(image.url, largeThumbnailUrls[surface === "popup" ? 0 : 1],
                "clearing the search and scrolling must reuse the completed large thumbnail");
            }
          }
          if (category === "3D") {
            // Non-Range GLB is now supported via bounded OPFS streaming.
            // External-dependency glTF still must not produce a standalone tile.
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
        const created = counters.contexts - reset.contexts;
        assert.ok(created > 0 && created <= 5,
          `${surface}: expected 1–5 new contexts across the complete thumbnail phase, got ${created}`);
        assert.equal(counters.contexts, counters.lost);
        const requestStats = await (await fetch(`${primaryOrigin}/advanced-requests.json`)).json();
        const twentyMibRangeBytes = requestStats.rangeTransferBytes?.["/twenty-mib-range.glb"] ?? 0;
        assert.ok(
          twentyMibRangeBytes > 0 && twentyMibRangeBytes < 1024 * 1024,
          `20 MiB GLB thumbnail must use selective Range (<1 MiB), got ${twentyMibRangeBytes} bytes`,
        );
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
        const category = filter("Frames").and(view.locator("button:enabled"));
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
        await filter("Frames").evaluate((node) => node.click());
        await view.getByRole("searchbox").fill("no matching sequence");
        assert.equal(await filter("Frames").isDisabled(), false);
        await view.getByRole("searchbox").fill("");
      }
      await website.locator("#add-frame").evaluate((node) => node.click());
      await popup.bringToFront();
      await popup.getByRole("button", { name: "Images", exact: true }).evaluate((node) => node.click());
      const lastFrame = tile(popup, "render_720_720_0_340_0.png");
      await lastFrame.scrollIntoViewIfNeeded();
      await lastFrame.locator('img[src^="blob:"]').waitFor();
      await popup.getByRole("button", { name: "Frames", exact: true }).evaluate((node) => node.click());
      await popup.getByText(/PNG · 72 × 72 · 18 frames/).waitFor();
      const requestTotals = await website.evaluate(() => fetch("/advanced-requests.json").then((r) => r.json()));
      const requests = Object.fromEntries(Object.entries(requestTotals)
        .map(([name, count]) => [name, count - (requestBaseline[name] ?? 0)]));
      // One website observation, then one Range probe, bounded prefix read and
      // sequential stream per surface. A source with unknown size can first
      // attempt a bounded complete read; no unbounded retry loop is permitted.
      assert.ok(requests["/large-quick.glb"] >= 7 && requests["/large-quick.glb"] <= 9,
        `large non-Range GLB request budget: expected 7–9, got ${requests["/large-quick.glb"]}`);
      assert.equal(requestTotals["/large-quick.glb"], completedLargeRequests,
        "completed large thumbnail must not reacquire the source on filter or scroll changes");
      assert.equal(requests["/compressed.ktx2"], 3, "unsupported KTX2 is attempted once per view");
      advancedMilestone.fixtureRequests = requests;
      await popup.getByRole("button", { name: /render_720_720_0.*18 frames/i }).evaluate((node) => node.click());
      await popup.getByAltText("Frame 1 / 18", { exact: true }).waitFor();
      await website.goto(`${primaryOrigin}/advanced-empty.html`);
      await waitForDetection("empty fixture after frame navigation");
      for (const view of [popup, sidePanel]) {
        await view.getByRole("button", { name: "Frames", exact: true }).waitFor({ state: "detached" });
        await view.getByRole("button", { name: "All", exact: true }).and(view.locator('[aria-pressed="true"]')).waitFor();
        await view.getByRole("button", { name: "Show all categories", exact: true }).click();
        await view.getByRole("button", { name: "Frames", exact: true }).and(view.locator("button:disabled")).waitFor();
        await view.getByRole("button", { name: "Show available categories", exact: true }).click();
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
      await waitForDetection("/sequence-file.html");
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
      await assertDetachedReceiver();
      await popup.evaluate(() => {
        Object.defineProperty(window, "showSaveFilePicker", {
          configurable: true,
          value: async () => { throw new DOMException("fixture picker context", "SecurityError"); },
        });
      });
      const archiveOriginals = createSequenceArchiveFixture();
      await popup.getByRole("button", { name: "Frames", exact: true }).click();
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
      await waitForRestoredHandoff(6, partialHandoff.getByRole("button", { name: /open side panel/i }).and(partialHandoff.locator("button:enabled")));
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
      await sidePanel.getByRole("button", { name: "Download sequence ZIP", exact: true }).waitFor({ state: "detached", timeout: 10_000 });
      await sidePanel.getByRole("button", { name: "Frames", exact: true }).waitFor({ state: "detached", timeout: 10_000 });
      assert.equal(await sidePanel.getByRole("button", { name: "Download sequence ZIP", exact: true }).count(), 0);
      advancedMilestone.sequenceHandoff = {
        freshAction: true,
        partialEntries: partialNames,
        staleRejected: true,
        fileBackedZip: { name: partialZip.name, size: partialZip.size, header: partialZip.header, entries: partialNames.length },
      };

      // Keep the inspected website foregrounded for the document transition,
      // just as when a user navigates after a Side Panel handoff.
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/material-card.html`);
      await waitForDetection("/material-card.html");
      const materialSources = await website.locator("section img").evaluateAll(async (images) => {
        await Promise.all(images.map((image) => image.decode()));
        return images.map((image) => ({ name: new URL(image.currentSrc).pathname.split("/").at(-1), width: image.naturalWidth, height: image.naturalHeight }));
      });
      assert.deepEqual(materialSources, ["paint_albedo.png", "paint_normalgl.png", "paint_roughness.png"].map((name) => ({ name, width: 72, height: 72 })));
      for (const [surface, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        await view.bringToFront();
        const filter = (name) => view.getByRole("button", { name, exact: true });
        try {
          await filter("Materials").and(view.locator("button:enabled")).click();
        } catch (error) {
          console.error(`${surface} material discovery`, await view.locator("body").innerText());
          throw error;
        }
        const thumbnail = view.locator("[data-material-thumbnail]").first();
        await thumbnail.waitFor();
        const image = await thumbnail.evaluate(async (img) => {
          await img.decode();
          const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          return {
            width: canvas.width,
            height: canvas.height,
            colored: data.some((value, i) => i % 4 === 0 && value !== data[i + 1] && data[i + 3] > 0),
            bytes: (await (await fetch(img.src)).blob()).size,
          };
        });
        assert.equal(image.width, 192);
        assert.equal(image.height, 112);
        assert.ok(image.colored && image.bytes > 0 && image.bytes <= 128 * 1024);
        await view.waitForFunction(() => window.__frillensRenderCounters.active === 0);
        assert.equal(await view.locator("canvas").count(), 0);
        const cached = await thumbnail.getAttribute("src");
        await filter("Images").click();
        await filter("Materials").click();
        assert.equal(await thumbnail.getAttribute("src"), cached, "Material cache survives filter switch");
        const bar = view.locator("[data-asset-filters]");
        const tops = await bar.locator("button").evaluateAll((buttons) =>
          buttons.map((button) => Math.round(button.getBoundingClientRect().top)),
        );
        assert.equal(new Set(tops).size, 1, "Sparse filters fit in one row");
        assert.equal(await filter("Video").count(), 0);
        await filter("Show all categories").click();
        assert.equal(await filter("Video").count(), 0);
        assert.equal(await filter("Audio").count(), 0);
        await filter("Show available categories").click();
        assert.equal(await filter("Video").count(), 0);
        advancedMilestone[surface].materialThumbnail = image;
      }
      await popupSwitch.evaluate((node) => node.click());
      await popup.getByRole("searchbox").waitFor({ state: "detached" });
      await sidePanel.getByRole("searchbox").waitFor({ state: "detached" });
      assert.equal(await popup.locator("[data-advanced-thumbnail]").count(), 0);
      assert.equal(await popup.locator("[data-material-thumbnail]").count(), 0);
      assert.equal(await sidePanel.locator("[data-material-thumbnail]").count(), 0);
      assert.equal(await sidePanel.locator("[data-advanced-thumbnail]").count(), 0);
    }
    if (!full) {
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/svg-motion-preview.html`);
      // The preceding material scenario deliberately ended detection.
      // This independent fixture must explicitly start a new inspection.
      await popupSwitch.and(popup.locator('button[aria-checked="false"]:enabled')).waitFor();
      await popup.bringToFront();
      await popupSwitch.evaluate((node) => node.click());
      await waitForDetection("/svg-motion-preview.html");
      const sampleImage = (locator, size = 30) => locator.evaluate(async (image, dim) => {
        await image.decode();
        const canvas = new OffscreenCanvas(dim, dim);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0, dim, dim);
        const data = ctx.getImageData(0, 0, dim, dim).data;
        const pixelAt = (x, y) => {
          const offset = (y * dim + x) * 4;
          return [data[offset], data[offset + 1], data[offset + 2], data[offset + 3]];
        };
        let alphaCount = 0;
        let bottomAlpha = 0;
        for (let y = 0; y < dim; y++) {
          for (let x = 0; x < dim; x++) {
            const alpha = data[(y * dim + x) * 4 + 3];
            if (alpha > 0) {
              alphaCount++;
              if (y >= Math.ceil(dim / 2) + 1) bottomAlpha++;
            }
          }
        }
        return {
          alphaCount,
          bottomAlpha,
          corner: pixelAt(1, 1),
          arrowShaft: pixelAt(Math.floor(dim / 2), Math.floor(dim / 3)),
          tray: pixelAt(Math.floor(dim / 2), Math.min(dim - 1, Math.round((19 / 24) * dim))),
          topCenter: pixelAt(Math.floor(dim / 2), Math.floor(dim / 6)),
        };
      }, size);
      for (const [surfaceName, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
        await view.bringToFront();
        const cards = view.locator('li > button[data-source-name^="inline-"][data-source-name$=".svg"]');
        await cards.nth(4).waitFor();
        assert.equal(await cards.count(), 5);
        const cases = new Set();
        let reportedDownloadName = null;
        for (let i = 0; i < 5; i++) {
          const card = cards.nth(i);
          await card.scrollIntoViewIfNeeded();
          const cardName = await card.getAttribute("data-source-name");
          const thumb = card.locator('img[src^="blob:"]');
          await thumb.waitFor();
          const thumbSample = await sampleImage(thumb, 24);
          assert.ok(thumbSample.alphaCount > 0, "SVG thumbnail must be visible");
          await card.click();
          const preview = view.getByRole("img", { name: "Preview", exact: true });
          await preview.waitFor();
          const previewSample = await sampleImage(preview, 24);
          assert.equal(previewSample.alphaCount, thumbSample.alphaCount, "detail matches thumbnail");
          const editor = view.getByRole("textbox", { name: "SVG source", exact: true });
          const source = await editor.inputValue();
          if (/M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z/.test(source)) {
            assert.match(source, /visibility="hidden"/);
            assert.match(source, /M0 0h24v24H0z/);
            // Non-painted bounding box corner stays transparent; arrow shaft and bottom tray render in authored rgb(215, 215, 215).
            for (const sample of [thumbSample, previewSample]) {
              assert.equal(sample.corner[3], 0, "non-painted bounding box corner must remain transparent");
              assert.ok(sample.arrowShaft[3] > 200, "download arrow shaft must render visibly");
              assert.ok(sample.tray[3] > 200, "download tray must render visibly");
              assert.ok(Math.abs(sample.arrowShaft[0] - 215) <= 2 && Math.abs(sample.arrowShaft[1] - 215) <= 2 && Math.abs(sample.arrowShaft[2] - 215) <= 2,
                `expected rgb(215,215,215) on arrow shaft, got ${sample.arrowShaft}`);
            }
            if (surfaceName === "popup") {
              reportedDownloadName = cardName;
              const [svgDownload] = await Promise.all([
                view.waitForEvent("download"),
                view.getByRole("button", { name: "Download", exact: true }).last().evaluate((node) => node.click()),
              ]);
              const downloadedSvg = readFileSync(await svgDownload.path(), "utf8");
              assert.match(downloadedSvg, /visibility="hidden"/, "individual download must preserve original visibility");
              assert.doesNotMatch(downloadedSvg, /visibility="visible"/, "individual download must not contain recovered preview attributes");
            }
            cases.add("reported-download");
          } else if (/stroke-dashoffset="29.7833px"/.test(source) && /visibility="hidden"/.test(source)) {
            cases.add("combined-nested");
          } else if (/stroke-dashoffset="29.7833px"/.test(source)) {
            cases.add("stroke");
          } else if (/M3\.00439 0C3\.09224/.test(source)) {
            assert.match(source, /opacity="0"/);
            cases.add("opacity");
          } else {
            assert.match(source, /opacity="0"/);
            assert.match(source, /255, 23, 68/);
            for (const sample of [thumbSample, previewSample]) {
              assert.ok(sample.topCenter[3] > 200 && sample.topCenter[1] > 150, "visible top layer must render");
              assert.equal(sample.bottomAlpha, 0, "intentionally hidden bottom layer must remain transparent");
            }
            cases.add("hidden-layer-protected");
          }
          await view.getByRole("button", { name: "Close details", exact: true }).click();
        }
        assert.deepEqual([...cases].sort(), [
          "combined-nested",
          "hidden-layer-protected",
          "opacity",
          "reported-download",
          "stroke",
        ]);
        if (surfaceName === "popup" && reportedDownloadName) {
          const checkbox = view.getByRole("checkbox", { name: new RegExp(reportedDownloadName.replace(".", "\\."), "i") }).first();
          await checkbox.evaluate((node) => node.click());
          assert.ok(await checkbox.isChecked(), "Expected reported SVG checkbox selected for ZIP verification");
          const [svgZip] = await Promise.all([
            view.waitForEvent("download"),
            view.getByRole("button", { name: "Download (ZIP)", exact: true }).evaluate((node) => node.click()),
          ]);
          const zipPath = await svgZip.path();
          const entries = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" }).trim().split("\n");
          assert.equal(entries.length, 1);
          const zippedSvg = execFileSync("unzip", ["-p", zipPath, entries[0]], { encoding: "utf8" });
          assert.match(zippedSvg, /visibility="hidden"/, "ZIP export must preserve original SVG visibility");
          assert.doesNotMatch(zippedSvg, /visibility="visible"/, "ZIP export must not contain recovered preview attributes");
          await checkbox.evaluate((node) => node.click());
        }
      }

      // Keep the toolbar icon unobstructed; exact counts remain in the tooltip.
      const readToolbar = (tabId) => popup.evaluate(async (id) => ({
        badge: await chrome.action.getBadgeText({ tabId: id }),
        title: await chrome.action.getTitle({ tabId: id }),
        defaultTitle: chrome.i18n.getMessage("extensionName"),
      }), tabId);
      const matchesToolbarCount = (state, expected) => state.badge === "" && (
        expected === null ? state.title === state.defaultTitle :
          new RegExp(`\\b${expected}\\b`).test(state.title.replaceAll(",", ""))
      );
      const assertToolbarCount = async (tabId, expected) => {
        const state = await readToolbar(tabId);
        assert.equal(state.badge, "", "Toolbar badge must never obscure the icon");
        assert.ok(matchesToolbarCount(state, expected), `Unexpected toolbar title: ${state.title}; expected ${expected}`);
      };
      const waitForToolbarCount = async (tabId, expected, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (matchesToolbarCount(await readToolbar(tabId), expected)) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await assertToolbarCount(tabId, expected);
      };
      const websiteTabId = await popup.evaluate(async (prefix) => {
        const all = await chrome.tabs.query({});
        return all.find((tab) => tab.url?.startsWith(prefix))?.id ?? null;
      }, primaryOrigin);
      assert.ok(typeof websiteTabId === "number", "Expected active fixture tab id");
      await waitForToolbarCount(websiteTabId, 5);

      // Navigate to >100-asset fixture (105 valid PNGs + 3 unverified 404s + 4 duplicates = 108 distinct).
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/badge-count.html`);
      await waitForDetection("/badge-count.html");
      await waitForToolbarCount(websiteTabId, 108);
      const badgeTitle108 = await popup.evaluate(
        (id) => chrome.action.getTitle({ tabId: id }),
        websiteTabId,
      );
      assert.match(badgeTitle108, /108/, `Expected exact count in tooltip, got "${badgeTitle108}"`);

      // Tooltip count must stay independent of Safe mode, search query, and category filters.
      await popup.bringToFront();
      await setSafe(popup, true);
      const searchBox = popup.getByRole("searchbox");
      await searchBox.fill("nonexistent-badge-filter-xyz");
      await assertToolbarCount(websiteTabId, 108);
      await searchBox.fill("");
      await popup.getByRole("button", { name: "Images", exact: true }).evaluate((node) => node.click());
      await assertToolbarCount(websiteTabId, 108);
      const expandFilters = popup.getByRole("button", { name: "Show all categories", exact: true });
      if (await expandFilters.count()) await expandFilters.evaluate((node) => node.click());
      await popup.getByRole("button", { name: "SVG", exact: true }).evaluate((node) => node.click());
      await assertToolbarCount(websiteTabId, 108);
      await popup.getByRole("button", { name: "All", exact: true }).evaluate((node) => node.click());
      await setSafe(popup, false);
      await assertToolbarCount(websiteTabId, 108);

      // Progressive registration adds 3 more distinct assets (108 -> 111) without summing Popup + Side Panel.
      await website.bringToFront();
      await website.locator("#add-badge-assets").click();
      await waitForToolbarCount(websiteTabId, 111);

      // Independent tab must not inherit the count.
      const otherTab = await context.newPage();
      try {
        await otherTab.goto(`${primaryOrigin}/badge-empty.html`);
        const otherTabId = await popup.evaluate(async (targetUrl) => {
          const all = await chrome.tabs.query({});
          return all.find((tab) => tab.url === targetUrl)?.id ?? null;
        }, `${primaryOrigin}/badge-empty.html`);
        assert.ok(typeof otherTabId === "number" && otherTabId !== websiteTabId);
        await assertToolbarCount(otherTabId, null);
        await assertToolbarCount(websiteTabId, 111);
      } finally {
        await otherTab.close();
      }

      // Four-digit tooltip count (1024 distinct declared assets).
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/badge-1024.html`);
      await waitForDetection("/badge-1024.html");
      await waitForToolbarCount(websiteTabId, 1024);
      const badgeTitle1024 = await popup.evaluate(
        (id) => chrome.action.getTitle({ tabId: id }),
        websiteTabId,
      );
      assert.match(badgeTitle1024, /1,?024/, `Expected exact 1024 count in tooltip, got "${badgeTitle1024}"`);

      // Same-origin navigation to an empty page clears stale count and reports "0" in the tooltip.
      await website.bringToFront();
      await website.goto(`${primaryOrigin}/badge-empty.html`);
      await waitForToolbarCount(websiteTabId, 0);
      const badgeTitle0 = await popup.evaluate(
        (id) => chrome.action.getTitle({ tabId: id }),
        websiteTabId,
      );
      assert.match(badgeTitle0, /\b0\b/, `Expected 0 in empty-page tooltip, got "${badgeTitle0}"`);

      // Turning detection OFF restores the default tooltip and keeps the icon clear.
      await popup.bringToFront();
      await popupSwitch.evaluate((node) => node.click());
      await waitForToolbarCount(websiteTabId, null);
      const titleOff = await popup.evaluate(
        (id) => chrome.action.getTitle({ tabId: id }),
        websiteTabId,
      );
      const expectedDefaultTitle = await popup.evaluate(() =>
        chrome.i18n.getMessage("extensionName"),
      );
      assert.equal(titleOff, expectedDefaultTitle);
    }
    assert.deepEqual(errors.flat(), [], "Packaged Quick surfaces must not throw");
    // Report only executed asset scenarios. Sequence handoff evidence lives in
    // advancedMilestone.sequenceHandoff; the former video-only fields were retired.
    return { startupMs, discoveryMs, viewers, details, sampleExports, localAssets, rasterExports, compressedAssets, advancedMilestone,
      bridgeMessages: bridgeMessages?.map(({ platformLookups, messages }) => ({ platformLookups, messages: [...new Set(messages)] })),
      loopbackGrant: true };
  } catch (error) {
    const surfaces = await Promise.all(diagnosticViews.map(async ([name, view, pageErrors]) => {
      await view.screenshot({ path: recorder.screenshotPath(`quick-${name}-failure.png`), timeout: 2500 }).catch(() => {});
      const state = await view.evaluate(() => ({
        detection: document.querySelector("[role=switch]")?.getAttribute("aria-checked"),
        filters: document.querySelector("[data-asset-filters]")?.textContent,
        search: document.querySelector("input[type=search]")?.value,
        assets: [...document.querySelectorAll("li > button[data-source-name]")].slice(0, 30).map((node) => node.parentElement.innerText),
      })).catch(String);
      return { name, pageErrors, state };
    }));
    const documentScope = await website?.evaluate(() => ({
      origin: location.origin, path: location.pathname, timeOrigin: performance.timeOrigin,
    })).catch(String);
    recorder.writeDiagnostic("detached-browser-state.json", { documentScope, surfaces, requests });
    throw error;
  } finally {
    await context?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const packagedManifest = JSON.parse(readFileSync(resolve(EXTENSION_DIR, "manifest.json"), "utf8"));
  assert.equal(packagedManifest.devtools_page, full ? "devtools.html" : undefined);
  const recorder = new QaEvidenceRecorder({
    rootDir: QA_ARTIFACTS_DIR,
    profile: profile.name,
  });
  const servers = await startFixtureServers({ primaryPort: 4188, secondaryPort: 4189 });
  try {
    const browser = await chromium.launch({ headless: true });
    recorder.setBrowserVersion(browser.version());
    let directReport;
    try {
      directReport = await runScenario(
        recorder,
        {
          group: "security-and-decode",
          name: "direct-browser-fixtures",
          expected: "Positive raster/SVG decode, animated tracks, WebGL1/2, and SVG XSS isolation pass.",
          summarize: (r) => `${r.decodeChecks.length} raster/SVG decodes, ${r.animatedChecks.length} animated tracks, WebGL1/2 OK`,
        },
        () => verifyDirectBrowserFixtures(browser, servers.primaryOrigin, servers.manifest),
      );
    } finally {
      await browser.close();
    }

    const nativeQuick = full
      ? null
      : await runScenario(
          recorder,
          {
            group: "lifecycle",
            name: "native-popup-and-sidepanel",
            expected: "Real toolbar Popup and docked Side Panel lifecycle, tab switch, and handoff pass.",
          },
          () => verifyNativeQuickViews(EXTENSION_DIR, servers.primaryOrigin, servers.secondaryOrigin, recorder),
        );

    const colorPalette = await runScenario(
      recorder,
      {
        group: "color-palette",
        name: "color-palette-workflows",
        expected: "Applied colors match in both views through DOM, theme, SPA and OFF changes; copy, export and large-DOM budgets pass.",
        summarize: (r) => `${r.colors} colors, ${r.large.elements} elements in ${r.large.workMs} ms of work (longest page task ${r.large.longestTaskMs} ms)`,
      },
      () => verifyColorPalette(EXTENSION_DIR, servers.primaryOrigin, recorder),
    );

    const quickViews = await runScenario(
      recorder,
      {
        group: "quick-views",
        name: "quick-mode-workflows",
        expected: "Discovery, previews, SVG edits, sequences, textures, 3D models, downloads, and ZIP export pass.",
      },
      () => verifyQuickViews(servers.primaryOrigin, servers.manifest, directReport, recorder),
    );

    const evidence = {
      profile: profile.name,
      timestamp: new Date().toISOString(),
      os: `${process.platform} (${process.arch})`,
      directBrowser: directReport,
      nativeQuick,
      colorPalette,
      quickViews,
      note: "Detailed asset tests use detached extension pages. Native surface checks use a real toolbar Popup and docked Side Panel. OS prompts and pickers require manual acceptance.",
    };
    writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
    const report = recorder.finalize();
    console.log("CHROMIUM E2E VERIFICATION PASSED:", EVIDENCE_PATH, "QA REPORT:", report.summaryPath);
  } catch (err) {
    recorder.finalize();
    throw err;
  } finally {
    await servers.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
