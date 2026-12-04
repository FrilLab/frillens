import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const ARTIFACT_DIR =
  process.env.FRILLENS_SCREENSHOT_DIR ||
  resolve(".output/svg-artifacts");
mkdirSync(ARTIFACT_DIR, { recursive: true });

const EXTENSION_DIR = resolve(".output/full/chrome-mv3");

function startFixtureServer() {
  return new Promise((resolvePromise, reject) => {
    const proc = spawn("node", ["scripts/asset-fixture.mjs"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error("Fixture server start timeout"));
    }, 5000);
    proc.stdout.on("data", (chunk) => {
      if (chunk.toString().includes("Fixture:")) {
        clearTimeout(timer);
        resolvePromise(proc);
      }
    });
    proc.stderr.on("data", (chunk) => {
      console.error("[fixture stderr]", chunk.toString());
    });
  });
}

async function runSvgBrowserHarness(browser) {
  let trapHits = 0;
  const trapServer = createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
  });
  await new Promise((r) => trapServer.listen(0, "127.0.0.1", r));
  const trapPort = trapServer.address().port;

  const page = await browser.newPage();
  const consoleErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => consoleErrors.push(err.message));

  await page.goto("http://127.0.0.1:4178/");
  await page.waitForTimeout(300);

  const pageFixtureCheck = await page.evaluate(async () => {
    const results = [];
    const imgs = Array.from(document.querySelectorAll("img"));
    for (const img of imgs) {
      const src = img.getAttribute("src") || "";
      if (src.includes("missing.png")) continue;
      if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) {
        results.push({
          src: src.slice(0, 80),
          ok: false,
          w: img.naturalWidth,
          h: img.naturalHeight,
        });
        continue;
      }
      const c = document.createElement("canvas");
      c.width = Math.min(128, img.naturalWidth);
      c.height = Math.min(128, img.naturalHeight);
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, c.width, c.height);
      let nonZero = 0;
      try {
        const data = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 0) nonZero += 1;
        }
        results.push({
          src: src.slice(0, 80),
          ok: nonZero > 0,
          w: img.naturalWidth,
          h: img.naturalHeight,
          nonZero,
        });
      } catch (e) {
        results.push({ src: src.slice(0, 80), ok: false, tainted: String(e) });
      }
    }
    return results;
  });

  console.log("Page fixture <img> check:", pageFixtureCheck);
  for (const item of pageFixtureCheck) {
    if (item.src.includes("unsupported.svg") || item.src.includes("fixture.jpg")) {
      continue;
    }
    assert.ok(
      item.ok,
      `Expected fixture image to render non-empty pixels: ${JSON.stringify(item)}`,
    );
  }

  const svgPaths = [
    "/fixture.svg",
    "/wood.svg",
    "/frillens-regression-128.svg",
    "/embedded-raster.svg",
    "/animated-standalone.svg",
  ];
  const mascotSvg = readFileSync(
    "/Users/mars112/Downloads/frillab-mascot.svg",
    "utf8",
  );

  const svgDecodeResults = await page.evaluate(
    async ({ paths, mascot }) => {
      const items = [];
      for (const path of paths) {
        const res = await fetch(path);
        const text = await res.text();
        items.push({ name: path, text });
      }
      items.push({ name: "frillab-mascot.svg", text: mascot });

      const out = [];
      for (const item of items) {
        const blob = new Blob([item.text], { type: "image/svg+xml" });
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement("canvas");
        const w = Math.max(1, Math.min(256, img.naturalWidth));
        const h = Math.max(1, Math.min(256, img.naturalHeight));
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        let nonTransparent = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 8) nonTransparent += 1;
        }
        URL.revokeObjectURL(url);
        out.push({
          name: item.name,
          width: img.naturalWidth,
          height: img.naturalHeight,
          nonTransparent,
          coverage: Number((nonTransparent / (w * h)).toFixed(3)),
        });
      }
      return out;
    },
    { paths: svgPaths, mascot: mascotSvg },
  );

  console.log("Direct Chromium SVG decode & pixel coverage:", svgDecodeResults);
  for (const r of svgDecodeResults) {
    assert.ok(r.width > 0 && r.height > 0, `Invalid dimensions for ${r.name}`);
    assert.ok(r.nonTransparent > 0, `Blank image for ${r.name}`);
  }

  const xssCheck = await page.evaluate(async (port) => {
    window.__xssTriggered = false;
    const malicious = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" onload="window.__xssTriggered=true">
      <script>window.__xssTriggered=true</script>
      <style>@import url("http://127.0.0.1:${port}/css-leak.png");</style>
      <rect width="64" height="64" fill="#1186ce"/>
      <image href="http://127.0.0.1:${port}/img-leak.png" width="16" height="16"/>
      <defs><filter id="f"><feImage href="http://127.0.0.1:${port}/fe-leak.png"/></filter></defs>
    </svg>`;
    const url = URL.createObjectURL(
      new Blob([malicious], { type: "image/svg+xml" }),
    );
    const img = new Image();
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    return {
      xss: window.__xssTriggered,
      w: img.naturalWidth,
      h: img.naturalHeight,
    };
  }, trapPort);

  await page.waitForTimeout(200);
  assert.equal(xssCheck.xss, false, "Script executed inside SVG <img>!");
  assert.equal(
    trapHits,
    0,
    `External trap server received ${trapHits} requests!`,
  );
  console.log(
    "Adversarial Chromium isolation verified: xss=false, externalRequests=0",
  );

  await page.screenshot({
    path: `${ARTIFACT_DIR}/fixture-page.png`,
    fullPage: true,
  });
  await page.close();
  trapServer.close();
  const unexpectedConsoleErrors = consoleErrors.filter(
    (msg) => !msg.includes("404 (Not Found)"),
  );
  assert.equal(
    unexpectedConsoleErrors.length,
    0,
    `Console errors on fixture page: ${unexpectedConsoleErrors.join("; ")}`,
  );
}

async function runExtensionTest() {
  const userDataDir = `/tmp/frillens-chrome-qa-${Date.now()}`;
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--auto-open-devtools-for-tabs",
      "--window-size=1440,960",
      "--remote-debugging-port=9240",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  try {
    const version = context.browser()?.version() ?? "unknown";
    console.log("Chrome/Chromium version:", version);

    const fixturePage = context.pages()[0] ?? (await context.newPage());
    await fixturePage.setViewportSize({ width: 1280, height: 860 });
    await fixturePage.goto("http://127.0.0.1:4178/");
    await fixturePage.waitForLoadState("networkidle");
    await fixturePage.waitForTimeout(1500);

    const cdpBrowser = await chromium.connectOverCDP("http://127.0.0.1:9240");
    try {
      const cdpCtx = cdpBrowser.contexts()[0];
      const dtPage = cdpCtx.pages().find((page) => page.url().startsWith("devtools://")) ??
        await cdpCtx.waitForEvent("page", { predicate: (page) => page.url().startsWith("devtools://"), timeout: 10_000 });
      assert.ok(dtPage, "DevTools window did not open");

      const dtErrors = [];
      dtPage.on("pageerror", (err) => dtErrors.push(err.message));

      // Open the registered FrilLens panel inside Chrome DevTools
      const panelInfo = await dtPage.evaluate(async () => {
        const legacy = await import("./ui/legacy/legacy.js");
        const iv = legacy.InspectorView.InspectorView.instance();
        const panels = iv.tabbedPane.tabIds();
        const fril = panels.find((id) => id.includes("FrilLens"));
        if (fril) await iv.showPanel(fril);
        return { panels, fril };
      });
      console.log("Opened DevTools panel:", panelInfo.fril);
      assert.ok(panelInfo.fril, "FrilLens panel was not registered in DevTools");

      await dtPage.waitForTimeout(1000);
      const panelFrame = dtPage
        .frames()
        .find((f) => f.url().endsWith("/panel.html"));
      assert.ok(panelFrame, "FrilLens panel.html iframe did not load inside DevTools");

      const extId = new URL(panelFrame.url()).host;
      console.log("Extension ID:", extId);

      // Reload the inspected page while DevTools is open so recorded HAR network bodies are populated.
      await fixturePage.reload({ waitUntil: "networkidle" });
      await dtPage.waitForTimeout(800);

      // Activate Asset Explorer inside real DevTools
      await panelFrame
        .getByRole("switch", { name: /detection/i, checked: false })
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(1500);

      // Filter to SVG category
      await panelFrame
        .getByRole("button", { name: /^SVG$/i })
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(1000);

      const safe = panelFrame.getByRole("button", { name: "Safe", exact: true });
      assert.equal(await safe.getAttribute("aria-pressed"), "true");
      // All mode shows restricted fixtures so their preview behavior can be inspected.
      await safe.evaluate((el) => el.click());

      // Scroll through every SVG card so IntersectionObserver triggers lazy thumbnail reads
      const cardCount = await panelFrame.locator("ul li").count();
      for (let i = 0; i < cardCount; i++) {
        await panelFrame.locator("ul li").nth(i).scrollIntoViewIfNeeded();
        await dtPage.waitForTimeout(120);
      }
      await dtPage.waitForTimeout(1000);
      await panelFrame.locator("ul li").first().scrollIntoViewIfNeeded();
      await dtPage.waitForTimeout(300);

      // Screenshot of SVG grid in Light theme inside Chrome DevTools
      await dtPage.screenshot({
        path: `${ARTIFACT_DIR}/devtools-svg-grid-light.png`,
      });

      // Verify rendered thumbnails inside the live DevTools panel!
      const svgThumbCheck = await panelFrame.evaluate(async () => {
        const cards = Array.from(document.querySelectorAll("ul li"));
        const out = [];
        for (const li of cards) {
          const title = li.querySelector("span[title]")?.getAttribute("title") ?? "";
          const img = li.querySelector("img");
          if (!img) {
            out.push({
              title,
              hasImg: false,
              statusText: li.textContent?.trim().slice(0, 120),
            });
            continue;
          }
          const w = img.naturalWidth;
          const h = img.naturalHeight;
          let nonZero = 0;
          if (w > 0 && h > 0) {
            const c = document.createElement("canvas");
            c.width = Math.min(96, w);
            c.height = Math.min(96, h);
            const ctx = c.getContext("2d");
            ctx.drawImage(img, 0, 0, c.width, c.height);
            try {
              const data = ctx.getImageData(0, 0, c.width, c.height).data;
              for (let i = 3; i < data.length; i += 4) {
                if (data[i] > 0) nonZero += 1;
              }
            } catch {}
          }
          out.push({ title, hasImg: true, w, h, nonZero });
        }
        return out;
      });
      console.log("Live DevTools SVG thumbnails:", svgThumbCheck);

      for (const expectedName of [
        "wood.svg",
        "frillens-regression-128.svg",
        "embedded-raster.svg",
        "animated-standalone.svg",
        "fixture.svg",
      ]) {
        const card = svgThumbCheck.find((c) => c.title === expectedName);
        assert.ok(card, `Missing SVG card in DevTools: ${expectedName}`);
        assert.ok(
          card.hasImg && card.w > 0 && card.h > 0 && card.nonZero > 0,
          `Thumbnail not rendered with visible pixels for ${expectedName}: ${JSON.stringify(card)}`,
        );
      }

      // The raw fixture contains a cyclic symbol. Its valid 24px consumer
      // should still resolve to a safe standalone image with visible pixels.
      const sprite = svgThumbCheck.find((card) => card.title === "sprite.svg");
      assert.ok(sprite, "Expected the raw SVG symbol library in All mode");
      assert.equal(sprite.hasImg, false, "The cyclic raw library stays restricted");
      const consumer = svgThumbCheck.find((card) =>
        /^inline-\d+\.svg$/.test(card.title) && card.w === 24 && card.h === 24 &&
        card.nonZero > 0 && card.nonZero < 100);
      assert.ok(consumer, "Expected a rendered thumbnail for the bounded sprite-check consumer");
      await panelFrame.getByRole("button", { name: new RegExp(consumer.title) }).first()
        .evaluate((el) => el.click());
      const resolved = panelFrame.getByRole("textbox", { name: "Resolved SVG (copy or download)" });
      await resolved.waitFor();
      assert.match(await resolved.inputValue(), /sprite-check/);

      // Verify unsupported.svg is NOT rendered as downloadable/ready (shows Export restricted)
      const unsupportedCard = svgThumbCheck.find(
        (c) => c.title === "unsupported.svg",
      );
      assert.ok(unsupportedCard, "Expected unsupported.svg metadata card");
      assert.equal(
        unsupportedCard.hasImg,
        false,
        "unsupported.svg should not render unsafe SVG thumbnail",
      );

      await safe.evaluate((el) => el.click());

      // Select wood.svg and verify detail preview + enabled Download + individual download filename
      await panelFrame
        .locator('button:has-text("wood.svg")')
        .first()
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(600);
      await dtPage.screenshot({
        path: `${ARTIFACT_DIR}/devtools-wood-svg-detail.png`,
      });
      const downloadBtn = panelFrame
        .getByRole("button", { name: /^Download$/i })
        .last();
      assert.equal(
        await downloadBtn.isDisabled(),
        false,
        "wood.svg Download should be enabled",
      );

      // Verify single-click individual download preserves wood.svg filename & valid SVG bytes
      const [singleDownload] = await Promise.all([
        dtPage.waitForEvent("download"),
        downloadBtn.evaluate((el) => el.click()),
      ]);
      assert.equal(
        singleDownload.suggestedFilename(),
        "wood.svg",
        "Expected original filename wood.svg without asset- prefix",
      );
      const singlePath = await singleDownload.path();
      assert.ok(singlePath, "Expected downloaded wood.svg path");
      const singleContent = readFileSync(singlePath, "utf8");
      const originalWood = await (await fetch("http://127.0.0.1:4178/wood.svg")).text();
      assert.equal(
        singleContent,
        originalWood,
        "Expected exported wood.svg to preserve original bytes untouched",
      );

      // Select frillens-regression-128.svg and verify detail preview
      await panelFrame
        .locator('button:has-text("frillens-regression-128.svg")')
        .first()
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(600);
      await dtPage.screenshot({
        path: `${ARTIFACT_DIR}/devtools-regression-128-detail.png`,
      });
      assert.equal(
        await downloadBtn.isDisabled(),
        false,
        "frillens-regression-128.svg Download should be enabled",
      );

      // Verify master checkbox selects visible readable assets and one-click ZIP download works
      const selectAll = panelFrame.getByLabel("Select visible");
      await selectAll.evaluate((el) => el.click());
      await dtPage.waitForTimeout(200);
      const batchDownloadBtn = panelFrame
        .getByRole("button", { name: "Download (ZIP)", exact: true });
      await panelFrame.evaluate(() => {
        const download = chrome.downloads.download.bind(chrome.downloads);
        chrome.downloads.download = (options) => {
          window.__frillensQaZipName = options.filename;
          return download(options);
        };
      });
      const saveZip = dtPage.waitForEvent("download");
      await batchDownloadBtn.evaluate((el) => el.click());
      const verifiedOnly = panelFrame.getByRole("button", { name: "Verified only", exact: true });
      if (await Promise.race([verifiedOnly.waitFor().then(() => true), saveZip.then(() => false)]))
        await verifiedOnly.evaluate((el) => el.click());
      const zipDownload = await saveZip;
      const zipPath = await zipDownload.path();
      assert.ok(zipPath, "Expected downloaded ZIP path");
      // Playwright can save under a temporary GUID. Check the name requested
      // from Chrome independently of the completed archive's bytes.
      assert.equal(await panelFrame.evaluate(() => window.__frillensQaZipName), "frillens-assets.zip");
      const zipText = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
      assert.ok(zipText.includes("wood.svg"), "ZIP missing wood.svg");
      assert.ok(
        zipText.includes("frillens-regression-128.svg"),
        "ZIP missing frillens-regression-128.svg",
      );
      assert.ok(
        !zipText.includes("unsupported.svg"),
        "ZIP must not contain unsafe unsupported.svg",
      );
      await panelFrame
        .getByRole("button", { name: /^Images$/i })
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      // After category change, selection and detail preview must be reset!
      const selectedLabel = await panelFrame
        .getByText(/^Selected:/)
        .textContent();
      assert.ok(
        selectedLabel?.includes("0"),
        `Expected selection reset on filter switch, got: ${selectedLabel}`,
      );

      // Switch back to SVG and verify dark theme
      await panelFrame
        .getByRole("button", { name: /^SVG$/i })
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(600);
      await dtPage.emulateMedia({ colorScheme: "dark" });
      await dtPage.waitForTimeout(300);
      await dtPage.screenshot({
        path: `${ARTIFACT_DIR}/devtools-svg-grid-dark.png`,
      });
      await dtPage.emulateMedia({ colorScheme: "light" });

      // Turning detection OFF clears all results
      await panelFrame
        .getByRole("switch", { name: /detection/i, checked: true })
        .evaluate((el) => el.click());
      await dtPage.waitForTimeout(300);
      const afterStopCount = await panelFrame.locator("ul li").count();
      assert.equal(afterStopCount, 0, "Expected Stop to clear all results");

      // Switch across all 5 DevTools tabs to confirm zero errors
      for (const label of [
        "Element Inspector",
        "Motion Inspector",
        "Shader Inspector",
        "GPU Inspector",
        "Asset Explorer",
      ]) {
        await panelFrame
          .getByRole("button", { name: new RegExp(label, "i") })
          .first()
          .evaluate((el) => el.click());
        await dtPage.waitForTimeout(150);
      }

      assert.equal(dtErrors.length, 0, `DevTools page errors: ${dtErrors.join("; ")}`);

      // Also verify popup.html in light & dark themes with zero runtime errors
      const popupPage = await context.newPage();
      const popupErrors = [];
      popupPage.on("pageerror", (e) => popupErrors.push(e.message));
      popupPage.on("console", (m) => {
        if (m.type() === "error") popupErrors.push(m.text());
      });
      await popupPage.goto(`chrome-extension://${extId}/popup.html`);
      await popupPage.waitForTimeout(300);
      await popupPage.screenshot({
        path: `${ARTIFACT_DIR}/extension-popup-light.png`,
      });
      await popupPage.emulateMedia({ colorScheme: "dark" });
      await popupPage.waitForTimeout(200);
      await popupPage.screenshot({
        path: `${ARTIFACT_DIR}/extension-popup-dark.png`,
      });
      assert.equal(popupErrors.length, 0, `Popup errors: ${popupErrors.join("; ")}`);
      await popupPage.close();

      await cdpBrowser.close();
    } catch (err) {
      await cdpBrowser.close().catch(() => {});
      throw err;
    }
  } finally {
    await context.close();
  }
}

async function main() {
  const fixtureProc = await startFixtureServer();
  try {
    const browser = await chromium.launch({ headless: true });
    try {
      await runSvgBrowserHarness(browser);
    } finally {
      await browser.close();
    }
    await runExtensionTest();
    console.log("ALL CHROMIUM RENDERING & EXTENSION VERIFICATION CHECKS PASSED!");
  } finally {
    fixtureProc.kill();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
