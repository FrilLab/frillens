import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

async function until(probe, description) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function attachView(cdp, targetId) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: false });
  let id = 0;

  // Native extension surfaces are browser-managed CDP targets, outside
  // Playwright's ordinary tab/Page model.
  return async (expression, userGesture = false) => {
    const requestId = ++id;
    let reply;
    const onReply = (event) => {
      if (event.sessionId !== sessionId) return;
      const response = JSON.parse(event.message);
      if (response.id === requestId) reply = response;
    };
    cdp.on("Target.receivedMessageFromTarget", onReply);
    try {
      await cdp.send("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({
          id: requestId,
          method: "Runtime.evaluate",
          params: { expression, userGesture, returnByValue: true },
        }),
      });
      const result = await until(() => reply, expression);
      assert.equal(result.error, undefined);
      assert.equal(result.result.exceptionDetails, undefined, expression);
      return result.result.result.value;
    } finally {
      cdp.off("Target.receivedMessageFromTarget", onReply);
    }
  };
}

export async function verifyNativeQuickViews(extension, primaryOrigin, secondaryOrigin) {
  const directory = mkdtempSync(join(tmpdir(), "frillens-native-"));
  let context;
  try {
    context = await chromium.launchPersistentContext(directory, {
      headless: false,
      channel: "chromium",
      args: [
        "--enable-unsafe-extension-debugging",
        "--remote-debugging-port=0",
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    });
    const port = readFileSync(join(directory, "DevToolsActivePort"), "utf8").split("\n")[0];
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const cdp = await browser.newBrowserCDPSession();
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
    assert.ok(!("devtools_page" in manifest));
    assert.ok(!("host_permissions" in manifest), "Native run uses the production manifest without test grants");
    const extensionId = new URL(worker.url()).hostname;
    const website = context.pages()[0];
    await website.goto(`${primaryOrigin}/`);
    const { targetInfos: tabs } = await cdp.send("Target.getTargets", { filter: [{ type: "tab" }] });
    const tab = tabs.find(({ url }) => url === website.url());
    assert.ok(tab, "Native fixture tab is missing");

    async function viewTarget(name) {
      const { targetInfos } = await cdp.send("Target.getTargets");
      return targetInfos.find(({ url }) => url === `chrome-extension://${extensionId}/${name}.html`);
    }

    await cdp.send("Extensions.triggerAction", { id: extensionId, targetId: tab.targetId });
    const popupTarget = await until(() => viewTarget("popup"), "native toolbar Popup");
    const popup = await attachView(cdp, popupTarget.targetId);
    const switchButton = 'document.querySelector("[role=switch]")';
    await until(() => popup(`${switchButton}?.disabled === false`), "Popup detection control");
    const source = 'document.body.innerText.includes("fixture.png")';
    assert.equal(await popup(`${switchButton}.getAttribute("aria-checked")`), "false");
    await popup(`${switchButton}.click()`, true);
    await until(() => popup(source), "Popup asset discovery using activeTab");

    await popup('document.querySelector(\'button[aria-label="Open side panel"]\').click()', true);
    const panelTarget = await until(() => viewTarget("sidepanel"), "native docked Side Panel");
    const sidePanel = await attachView(cdp, panelTarget.targetId);
    await until(async () => !(await viewTarget("popup")), "native Popup closure");
    await until(() => sidePanel(source), "shared detection and Side Panel assets");
    assert.ok(!context.pages().some((page) => page.url().startsWith(`chrome-extension://${extensionId}/`)),
      "Native check must use browser-managed surfaces");

    const otherTab = await context.newPage();
    await otherTab.goto(`${primaryOrigin}/dom-coverage.html`);
    await otherTab.bringToFront();
    const isOff = `${switchButton}?.getAttribute("aria-checked") === "false" && !(${source})`;
    await until(() => sidePanel(isOff), "Side Panel clears the previous tab");
    await website.bringToFront();
    await until(() => sidePanel(source), "Side Panel restores the opted-in tab");
    await website.goto(`${secondaryOrigin}/cors-ok.png`);
    await until(() => sidePanel(isOff), "cross-origin navigation clears inspection");
    await website.goto(`${primaryOrigin}/`);
    await until(() => sidePanel(isOff), "returning to the original site stays OFF");

    // The real toolbar surface keeps its activeTab grant on the fixture origin.
    await website.goto(`${primaryOrigin}/advanced.html`);
    await website.locator('body[data-advanced-ready="true"]').waitFor();
    await cdp.send("Extensions.triggerAction", { id: extensionId, targetId: tab.targetId });
    const advancedTarget = await until(() => viewTarget("popup"), "native advanced Popup");
    const advancedPopup = await attachView(cdp, advancedTarget.targetId);
    await until(() => advancedPopup(`${switchButton}?.disabled === false`), "native advanced detection control");
    assert.equal(await advancedPopup(`${switchButton}.getAttribute("aria-checked")`), "false");
    await advancedPopup(`${switchButton}.click()`, true);

    // Only fixed, trusted expressions are sent to Runtime.evaluate.
    // Labels select an expression; they are never interpolated into code.
    const filters = new Map([
      ["3D", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "3D")'],
      ["Textures", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Textures")'],
      ["Fonts", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Fonts")'],
      ["Images", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Images")'],
      ["Sequences", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Sequences")'],
    ]);
    const filter = (label) => {
      const expression = filters.get(label);
      assert.ok(expression, "Unknown native fixture filter");
      return expression;
    };
    async function verifyNativeThumbnails(view) {
      for (const [category, file, format] of [
        ["3D", "fixture.glb", "glb"],
        ["Textures", "fixture.hdr", "hdr"],
        ["Textures", "fixture.ktx2", "ktx2"],
        ["Fonts", "fixture.woff2", "woff2"],
      ]) {
        const control = filter(category);
        await until(() => view(`(${control})?.disabled === false`), `native ${category} filter`);
        await view(`(${control}).click()`);
        const card = `document.querySelector('li > button span[title="${file}"]')?.closest("button")`;
        await until(() => view(`Boolean(${card})`), `native ${file} card`);
        await view(`(${card}).scrollIntoView({block:"nearest"})`);
        await until(() => view(`(${card})?.querySelector('img[data-advanced-thumbnail="${format}"]')?.naturalWidth === 192`), `native ${file} static PNG`);
      }
      assert.equal(await view('document.querySelectorAll("canvas").length'), 0);
    }
    await verifyNativeThumbnails(advancedPopup);
    await advancedPopup("setTimeout(() => window.close(), 0); true");
    await until(async () => !(await viewTarget("popup")), "advanced native Popup closure");
    await verifyNativeThumbnails(sidePanel);

    const images = filter("Images");
    await sidePanel(`(${images}).click()`);
    for (const angle of [0, 90, 180, 270]) {
      const frame = `document.querySelector('li > button span[title="turn_angle_${angle}.png"]')?.closest("button")`;
      await until(() => sidePanel(`Boolean(${frame})`), "native sequence frame");
      await sidePanel(`(${frame}).scrollIntoView({block:"nearest"})`);
      await until(() => sidePanel(`(${frame})?.querySelector('img[src^="blob:"]')?.complete === true`), "native validated frame");
    }
    const sequences = filter("Sequences");
    await until(() => sidePanel(`(${sequences})?.disabled === false`), "native Sequences filter");
    await sidePanel(`(${sequences}).click()`);
    const rotation = '[...document.querySelectorAll("li > button")].find((button) => button.textContent.includes("turn_angle"))';
    await until(() => sidePanel(`Boolean(${rotation})`), "native rotation card");
    await sidePanel(`(${rotation}).click()`);
    await until(() => sidePanel(`document.querySelector('img[alt="Frame 1 / 4"]')?.complete === true`), "native sequence playback");
    await sidePanel(`document.querySelector('button[aria-label="Next frame"]').click()`);
    await until(() => sidePanel('document.body.innerText.includes("Frame 2 / 4 · 90°")'), "native angular navigation");
    await sidePanel(`${switchButton}.click()`, true);
    await until(() => sidePanel(`${switchButton}?.getAttribute("aria-checked") === "false" && !document.querySelector("img[data-advanced-thumbnail], input[type=range]")`), "native OFF clears the sequence");

    const { product } = await cdp.send("Browser.getVersion");
    await browser.close();
    return { product, productionManifest: true, toolbarPopup: true, dockedSidePanel: true,
      sharedDetection: true, popupClosed: true, tabSwitchCleared: true, crossOriginStopped: true, advancedThumbnails: true, sequenceNavigation: true };
  } finally {
    await context?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
