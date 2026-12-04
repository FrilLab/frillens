import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

const names = ["wood.svg", "gold.svg", "diamond.svg"];
const homepage = "https://www.w3schools.com/";
const extension = resolve(".output/full/chrome-mv3");
const profile = await mkdtemp(join(tmpdir(), "frillens-w3schools-"));
const port = Number(process.env.FRILLENS_W3_CDP_PORT ?? 9242);
let context;
let cdp;
try {
  context = await chromium.launchPersistentContext(profile, {
    headless: false,
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--auto-open-devtools-for-tabs",
      `--remote-debugging-port=${port}`,
    ],
  });
  const inspected = context.pages()[0];
  const responses = new Map();
  inspected.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.hostname !== "pathfinder.w3schools.com" || !names.includes(url.pathname.split("/").pop())) return;
    const headers = await response.allHeaders();
    responses.set(url.href, {
      status: response.status(),
      mime: headers["content-type"] ?? null,
      cors: headers["access-control-allow-origin"] ?? null,
    });
  });
  await inspected.goto(homepage, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await inspected.waitForFunction((names) => names.every((name) =>
    [...document.images].some((image) => image.currentSrc.endsWith(`/${name}`) && image.naturalWidth > 0),
  ), names, { timeout: 15_000 });

  cdp = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const devtoolsContext = cdp.contexts()[0];
  const devtools = devtoolsContext.pages().find((page) => page.url().startsWith("devtools://")) ??
    await devtoolsContext.waitForEvent("page", {
      predicate: (page) => page.url().startsWith("devtools://"),
      timeout: 10_000,
    });
  if (!devtools) throw new Error("DevTools window did not open");
  await devtools.evaluate(async () => {
    const { InspectorView } = await import("./ui/legacy/legacy.js");
    const view = InspectorView.InspectorView.instance();
    const panel = view.tabbedPane.tabIds().find((id) => id.includes("FrilLens"));
    if (!panel) throw new Error("FrilLens DevTools panel missing");
    await view.showPanel(panel);
  });
  const panel = devtools.frameLocator('iframe[src$="/panel.html"]');
  await panel.getByRole("switch", { name: /detection/i, checked: false }).evaluate((button) => button.click());

  const observed = await inspected.evaluate(async (names) => {
    const results = [];
    for (const name of names) {
      const source = [...document.images].find((image) => image.currentSrc.endsWith(`/${name}`));
      const url = source?.currentSrc;
      if (!url || new URL(url).hostname !== "pathfinder.w3schools.com") continue;
      let pageReadStatus = null;
      try {
        const response = await fetch(url, {
          credentials: "omit", mode: "cors", redirect: "manual",
          referrerPolicy: "no-referrer", cache: "force-cache",
        });
        pageReadStatus = response.status;
      } catch {}
      results.push({ name, url, websiteRendered: source.naturalWidth > 0, pageReadStatus });
    }
    return results;
  }, names);

  async function sample(testDownloads) {
    const record = [];
    for (const item of observed) {
      const { url, name } = item;
      const search = panel.getByRole("searchbox");
      await search.fill(name);
      const button = panel.getByRole("button", { name: new RegExp(name.replace(".", "\\.")) }).first();
      await button.waitFor({ timeout: 15_000 });
      await button.evaluate((element) => element.click());
      const detail = panel.locator("section").first().locator("h3").first().locator("..");
      const { har, resources } = await panel.locator("body").evaluate(async (_, url) => {
        const entries = await new Promise((resolve) => chrome.devtools.network.getHAR((log) => resolve(log.entries)));
        const matches = await new Promise((resolve) => chrome.devtools.inspectedWindow.getResources((items) =>
          resolve(items.filter((item) => item.url === url)),
        ));
        const read = (item) => new Promise((resolve) => {
          const timeout = setTimeout(() => resolve(null), 2500);
          item.getContent((body) => {
            clearTimeout(timeout);
            resolve(typeof body === "string" ? body.length : null);
          });
        });
        return {
          har: await Promise.all(entries.filter((entry) => entry.request.url === url).slice(-3).map(async (entry) =>
            ({ status: entry.response.status, bodyCharacters: await read(entry) }),
          )),
          resources: await Promise.all(matches.slice(0, 3).map(read)),
        };
      }, url);
      await detail.getByRole("img").first().waitFor({ timeout: 5000 }).catch(() => {});
      const preview = await detail.locator("img").first().evaluate((img) => ({
        decoded: img.complete && img.naturalWidth > 0,
        kind: img.src.startsWith("blob:") ? "validated_blob" : "native_url",
      }), undefined, { timeout: 5000 }).catch(() => null);
      const download = detail.getByRole("button", { name: /^Download(?: sanitized SVG)?$/i });
      const canExport = await download.isEnabled().catch(() => false);
      let originalDownload = null;
      const original = detail.getByRole("button", { name: "Download original (unverified)", exact: true });
      if (await original.count()) {
        await original.evaluate((element) => element.click());
        const terminal = detail.getByText(/original download completed|interrupted the original download|could not start/i);
        originalDownload = await terminal.textContent({ timeout: 8000 }).catch(() => "completion unavailable");
      }
      let safeExport = null;
      let zip = null;
      if (canExport && testDownloads) {
        const saved = devtools.waitForEvent("download", { timeout: 7000 }).catch(() => null);
        await download.evaluate((element) => element.click());
        const file = await saved;
        safeExport = file ? (await file.failure()) === null : false;

        const checkbox = panel.getByRole("checkbox", { name: new RegExp(name.replace(".", "\\.")) }).first();
        await checkbox.check();
        const batch = panel.getByRole("button", { name: "Download (ZIP)", exact: true });
        const archive = devtools.waitForEvent("download", { timeout: 7000 }).catch(() => null);
        await batch.evaluate((element) => element.click());
        const zipFile = await archive;
        zip = zipFile ? (await zipFile.failure()) === null && zipFile.suggestedFilename().endsWith(".zip") : false;
        await checkbox.uncheck().catch(() => {});
      }
      record.push({
        ...item,
        response: responses.get(url) ?? null,
        frilLensDiscovered: true,
        preview,
        har,
        resources,
        safeExport,
        zip,
        sanitization: canExport ? (await download.textContent())?.includes("sanitized") : null,
        extensionContextAcquisition: "requires interactive optional-host grant",
        originalDownload,
      });
    }
    return record;
  }

  const before = await sample(false);
  await writeFile(".output/w3schools-evidence.json", JSON.stringify({ before }, null, 2));
  const loaded = inspected.waitForEvent("load", { timeout: 30_000 });
  await panel.getByRole("button", { name: "Reload without cache", exact: true }).evaluate((button) => button.click());
  await loaded;
  await panel.getByRole("switch", { name: /detection/i, checked: true }).waitFor();
  const after = await sample(true);
  const report = { chromium: context.browser()?.version(), before, after };
  await writeFile(".output/w3schools-evidence.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await cdp?.close().catch(() => {});
  await context?.close().catch(() => {});
  await rm(profile, { force: true, recursive: true });
}
