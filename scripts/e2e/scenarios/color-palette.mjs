import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

// Canonical values rendered by /color-palette.html in its light theme.
const COMMON = [
  "#1186ce", "#1186d0", "rgba(255, 205, 73, 0.5)", "#7a1fa2", "#00695c", "#ad1457",
  "color(display-p3 1 0 0)", "oklch(0.7 0.3 150)", "#5d4037", "#455a64",
  "rgba(0, 0, 0, 0.12)", "#c0ca33", "#e65100", "#283593", "#33691e", "#004d40",
  "#0d47a1", "#880e4f", "#bf360c", "#1b5e20", "#006064", "#4e342e", "#fff8e1",
];
const LIGHT = ["#fdfdfd", "#18181b"];
const DARK = ["#101014", "#f4f4f5"];

export async function verifyColorPalette(extensionDir, origin, recorder) {
  const scratch = mkdtempSync(resolve(tmpdir(), "frillens-colors-e2e-"));
  const extension = resolve(scratch, "extension");
  cpSync(extensionDir, extension, { recursive: true });
  const manifestPath = resolve(extension, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  // Loopback-only test grant, as in the other detached-view scenarios.
  manifest.host_permissions = ["http://127.0.0.1/*"];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  let context;
  try {
    context = await chromium.launchPersistentContext(resolve(scratch, "profile"), {
      headless: false,
      channel: "chromium",
      acceptDownloads: true,
      colorScheme: "light",
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const extensionOrigin = `chrome-extension://${new URL(worker.url()).host}`;
    const website = context.pages()[0];
    const requests = [];
    website.on("request", (request) => requests.push(request.url()));
    await website.goto(`${origin}/color-palette.html`);
    const tab = await worker.evaluate(async (url) => {
      const [item] = await chrome.tabs.query({ url });
      return { id: item.id, windowId: item.windowId };
    }, `${origin}/*`);

    const errors = [];
    async function openView(name, size) {
      const created = context.waitForEvent("page");
      await worker.evaluate((url) => chrome.windows.create({ url }), `${extensionOrigin}/${name}.html`);
      const view = await created;
      await view.setViewportSize(size);
      view.on("pageerror", (error) => errors.push(`${name}: ${error.message}`));
      await view.addInitScript((windowId) => {
        if (!globalThis.chrome?.tabs?.query) return;
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = ({ currentWindow, ...filter }) =>
          query(currentWindow ? { ...filter, windowId } : filter);
        window.__copied = [];
        const write = navigator.clipboard.writeText.bind(navigator.clipboard);
        navigator.clipboard.writeText = async (text) => {
          window.__copied.push(text);
          // Unfocused detached pages cannot write to the system clipboard.
          await write(text).catch(() => {});
        };
        window.__saved = [];
        const create = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => {
          if (blob.type.startsWith("text/") || blob.type === "application/json") window.__saved.push(blob);
          return create(blob);
        };
      }, tab.windowId);
      await view.goto(`${extensionOrigin}/${name}.html`);
      await view.getByRole("switch").and(view.locator("button:enabled")).waitFor();
      return view;
    }
    const popup = await openView("popup", { width: 400, height: 580 });
    const sidePanel = await openView("sidepanel", { width: 420, height: 900 });
    const views = [popup, sidePanel];
    const button = (view, name) => view.getByRole("button", { name, exact: true });
    const press = (locator) => locator.evaluate((node) => node.click());
    const shown = (view) => view.locator("[data-color]").evaluateAll((nodes) => nodes.map((node) => node.dataset.color));
    const title = (view, color) => view.locator(`[data-color=${JSON.stringify(color)}]`).getAttribute("title");
    async function expectColors(expected, label) {
      const wanted = [...expected].sort();
      for (const view of views) {
        try {
          await view.waitForFunction((json) =>
            JSON.stringify([...document.querySelectorAll("[data-color]")].map((node) => node.dataset.color).sort()) === json,
            JSON.stringify(wanted), { timeout: 20_000, polling: 100 });
        } catch {
          assert.deepEqual((await shown(view)).sort(), wanted, label);
        }
      }
    }
    const collector = () => worker.evaluate(async (tabId) => {
      const [reply] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const state = globalThis.__frillensColorsV1;
          return state
            ? { workMs: state.workMs, elements: state.elements, revision: state.revision, scanning: state.scanning, limited: state.limited }
            : null;
        },
      });
      return reply.result;
    }, tab.id);

    assert.equal(await collector(), null, "No collection before detection is ON");
    await press(popup.getByRole("switch"));
    for (const view of views) {
      // Collection runs before the Colors category is ever opened.
      await press(button(view, "Colors"));
      await view.locator("[data-color-palette]").waitFor();
    }
    await expectColors([...COMMON, ...LIGHT], "Initial applied palette");
    assert.deepEqual(await shown(popup), await shown(sidePanel), "Both views order the same colors");
    for (const view of views) {
      assert.equal(await button(view, "Safe").count(), 0, "Safe does not apply to colors");
      assert.equal(await view.getByRole("button", { name: /ZIP/ }).count(), 0, "ZIP does not apply to colors");
      assert.equal(await button(view, "Filter and sort").count(), 0, "File metadata filters do not apply to colors");
      assert.equal(await view.getByRole("searchbox", { name: "Search colors" }).count(), 1);
      assert.match(await view.locator("[data-color-count]").innerText(), new RegExp(`^${COMMON.length + 2} `));
      assert.match(await title(view, "#1186ce"), /Uses: 3\n/, "Two backgrounds and one gradient");
      // Variable evidence is published after the elements themselves.
      for (const [color, name] of [["#1186ce", "--brand"], ["#18181b", "--ink"], ["#fdfdfd", "--surface"]])
        await view.locator(`[data-color="${color}"][title$="${name}"]`).waitFor({ timeout: 10_000 });
    }
    const filter = (view) => view.getByRole("combobox", { name: "Color usage" });
    await filter(popup).selectOption("variables");
    await popup.locator('[data-color="#ff69b4"]').waitFor();
    assert.match(await title(popup, "#ff69b4"), /Declared, not applied/);
    await filter(popup).selectOption("svg");
    assert.deepEqual((await shown(popup)).sort(), ["#0d47a1", "#1b5e20", "#880e4f", "#bf360c"]);
    await filter(popup).selectOption("all");

    for (const [name, view] of [["popup", popup], ["sidepanel", sidePanel]]) {
      for (const scheme of ["light", "dark"]) {
        await view.emulateMedia({ colorScheme: scheme });
        await view.screenshot({ path: recorder.screenshotPath(`color-palette-${name}-${scheme}.png`), animations: "disabled" });
      }
      const overflow = await view.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 0, `${name} must not scroll horizontally`);
    }

    // Copy and export: exact text in each representation.
    const format = popup.getByRole("combobox", { name: "Color format" });
    const copied = () => popup.evaluate(() => window.__copied.at(-1));
    const copy = async (color) => {
      await press(popup.locator(`[data-color=${JSON.stringify(color)}]`));
      return copied();
    };
    assert.equal(await copy("rgba(255, 205, 73, 0.5)"), "#FFCD4980");
    await format.selectOption("rgb");
    assert.equal(await copy("#1186ce"), "rgb(17, 134, 206)");
    await format.selectOption("hsl");
    assert.equal(await copy("#1186ce"), "hsl(202.9, 84.8%, 43.7%)");
    assert.equal(await copy("color(display-p3 1 0 0)"), "color(display-p3 1 0 0)");
    await format.selectOption("hex");
    await press(button(popup, "Copy all"));
    assert.equal((await copied()).split("\n").length, COMMON.length + 2);
    await popup.locator('[data-color="#1186ce"]').locator("xpath=..").getByRole("checkbox").evaluate((node) => node.click());
    async function save(type) {
      await press(button(popup, "Export"));
      const [download] = await Promise.all([popup.waitForEvent("download"), press(button(popup, type))]);
      await download.path();
      return popup.evaluate(() => window.__saved.at(-1).text());
    }
    assert.equal(await save("CSS"), ":root {\n  --color-1: #1186ce;\n}\n");
    assert.deepEqual(JSON.parse(await save("JSON")).colors, [{
      hex: "#1186CE", rgb: "rgb(17, 134, 206)", hsl: "hsl(202.9, 84.8%, 43.7%)",
      alpha: 1, usageCount: 3, sources: ["background-color", "background-image"], variables: ["--brand"],
    }]);
    assert.equal(await save("TXT"), "#1186CE\n");
    const complete = await sidePanel.evaluate(() => {
      const list = [...document.querySelectorAll("[data-color]")].map((node) => node.dataset.color);
      return list.every((color) => CSS.supports("color", color));
    });
    assert.ok(complete, "Every canonical value is valid CSS");

    // Dynamic DOM: insertion, modification and removal.
    await website.evaluate(() => {
      document.getElementById("dynamic").innerHTML = '<p id="late" style="color:#00838f">Late</p>';
    });
    await expectColors([...COMMON, ...LIGHT, "#00838f"], "Inserted element");
    await website.evaluate(() => { document.getElementById("late").style.color = "#9e9d24"; });
    await expectColors([...COMMON, ...LIGHT, "#9e9d24"], "Modified element");
    await website.evaluate(() => document.getElementById("late").remove());
    await expectColors([...COMMON, ...LIGHT], "Removed element");
    await website.evaluate(() => {
      const sheet = document.styleSheets[0];
      sheet.insertRule("#scheme{background:#37474f}", sheet.cssRules.length);
    });
    await expectColors([...COMMON, ...LIGHT, "#37474f"], "Script-inserted rule");
    await website.evaluate(() => {
      const sheet = document.styleSheets[0];
      sheet.deleteRule(sheet.cssRules.length - 1);
    });
    await expectColors([...COMMON, ...LIGHT], "Deleted rule");

    // Theme attribute and system color scheme.
    await website.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expectColors([...COMMON, ...DARK], "Dark theme attribute");
    await website.emulateMedia({ colorScheme: "dark" });
    await expectColors([...COMMON, ...DARK, "#2b2b55"], "Dark color scheme");
    await website.emulateMedia({ colorScheme: "light" });
    await website.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await expectColors([...COMMON, ...LIGHT], "Restored light theme");

    // SPA route change: the previous route must not remain.
    await website.evaluate(() => {
      history.pushState({}, "", "/color-palette.html?route=2");
      document.body.innerHTML = '<p style="color:#4527a0">Route two</p>';
    });
    await expectColors(["#4527a0", "#fdfdfd"], "SPA navigation");
    assert.ok(requests.every((url) => url.startsWith(origin)), "Collection requests no resource");
    const before = requests.length;
    await website.evaluate(() => document.body.append("x"));
    assert.equal(requests.length, before);

    // Same-origin document navigation to a large page, then bounded updates.
    await website.goto(`${origin}/color-palette-large.html`);
    await website.evaluate(() => {
      window.__tasks = [];
      new PerformanceObserver((list) => window.__tasks.push(...list.getEntries().map((entry) => entry.duration)))
        .observe({ type: "longtask", buffered: false });
    });
    const started = performance.now();
    // 120 row colors, tag text and background, and the row border. The body
    // color is declared but inherited by no text of its own.
    await popup.waitForFunction(() => document.querySelectorAll("[data-color]").length === 123, undefined, { timeout: 30_000, polling: 100 })
      .catch(async () => assert.equal((await shown(popup)).length, 123, "Large page palette"));
    const settled = async (revision) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        const state = await collector();
        if (state && !state.scanning && state.elements > 0 && state.revision > revision) return state;
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error("Color collection did not settle");
    };
    const first = await settled(0);
    const visibleMs = Math.round(performance.now() - started);
    assert.ok(first.elements > 10_000 && !first.limited, `Expected the complete large page: ${JSON.stringify(first)}`);
    await expectColors(await shown(sidePanel), "Large page consistency");
    await website.evaluate(() => {
      const rows = document.querySelectorAll(".row span");
      for (let index = 0; index < 50; index++) rows[index].style.color = "#d500f9";
    });
    await popup.locator('[data-color="#d500f9"]').waitFor({ timeout: 30_000 });
    assert.match(await title(popup, "#d500f9"), /Uses: 50\n/);
    const updated = await collector();
    const tasks = await website.evaluate(() => window.__tasks);
    const large = {
      elements: first.elements,
      visibleMs,
      workMs: Math.round(first.workMs),
      updateWorkMs: Math.round(updated.workMs - first.workMs),
      longestTaskMs: Math.round(Math.max(0, ...tasks)),
    };
    assert.ok(large.updateWorkMs < large.workMs / 2, `A small update must not rescan the page: ${JSON.stringify(large)}`);
    assert.ok(large.longestTaskMs < 200, `Collection must not block the page: ${JSON.stringify(large)}`);

    // OFF releases page state and both palettes.
    await press(popup.getByRole("switch"));
    for (const view of views) await view.locator("[data-color-palette]").waitFor({ state: "detached" });
    assert.equal(await collector(), null, "OFF releases the collector");
    assert.deepEqual(errors, [], "Color views must not throw");
    recorder.recordMetric("colorPaletteLargeDom", large);
    return { colors: COMMON.length + LIGHT.length, large };
  } finally {
    await context?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}
