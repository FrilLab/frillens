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
  return async (expression, userGesture = false, completedAfterClosure) => {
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
      // A real toolbar Popup can be destroyed by a successful action before
      // Chromium delivers Runtime.evaluate's response. Only actions that
      // explicitly expect closure may use an independently verified outcome.
      const result = await until(async () => {
        if (reply) return { reply };
        if (completedAfterClosure && await completedAfterClosure()) {
          return { completed: true };
        }
        return undefined;
      }, expression);
      if (result.completed) return undefined;
      const response = result.reply;
      assert.equal(response.error, undefined);
      assert.equal(response.result.exceptionDetails, undefined, expression);
      return response.result.result.value;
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
    const source = 'document.body?.innerText.includes("fixture.png") === true';
    assert.equal(await popup(`${switchButton}.getAttribute("aria-checked")`), "false");
    await until(() => popup('document.querySelectorAll("[data-discovery-scope] input").length === 3'), "OFF scope picker");
    await popup(`${switchButton}.click()`, true);
    await until(() => popup(source), "Popup verified asset discovery using activeTab");
    const safeButton = '[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Safe")';
    assert.equal(await popup(`(${safeButton})?.getAttribute("aria-pressed")`), "true");
    assert.equal(await popup('document.querySelector(\'li > button[data-source-name="fixture.glb"]\') === null'), true);
    assert.equal(await popup('document.querySelector("[data-discovery-scope]") === null'), true);

    assert.ok(!(await viewTarget("sidepanel")), "Side Panel must not already be open");
    await popup(
      'document.querySelector(\'button[aria-label="Open side panel"]\').click()',
      true,
      async () => Boolean(await viewTarget("sidepanel")) && !(await viewTarget("popup")),
    );
    const panelTarget = await until(() => viewTarget("sidepanel"), "native docked Side Panel");
    const sidePanel = await attachView(cdp, panelTarget.targetId);
    await until(async () => !(await viewTarget("popup")), "native Popup closure");
    // CDP may expose the Side Panel target before its document and React UI
    // have mounted. Wait for readiness without treating an absent body as success.
    await until(() => sidePanel(`${switchButton}?.disabled === false`), "native Side Panel detection control");
    await until(() => sidePanel(source), "shared detection and Side Panel assets");
    assert.equal(await sidePanel('document.querySelector("[data-discovery-scope]") === null'), true);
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
    // Structural model/texture inspection intentionally requires Safe OFF.
    for (const view of [advancedPopup, sidePanel]) {
      await until(() => view(`Boolean(${safeButton})`), "native Safe control");
      if (await view(`(${safeButton}).getAttribute("aria-pressed") === "true"`))
        await view(`(${safeButton}).click()`);
      await until(() => view(`(${safeButton}).getAttribute("aria-pressed") === "false"`), "native all-assets mode");
    }

    // Only fixed, trusted expressions are sent to Runtime.evaluate.
    // Labels select an expression; they are never interpolated into code.
    const filters = new Map([
      ["3D", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "3D")'],
      ["Textures", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Textures")'],
      ["Fonts", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Fonts")'],
      ["Images", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Images")'],
      ["Frames", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Frames")'],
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
        const card = `document.querySelector('li > button[data-source-name="${file}"]')`;
        await until(() => view(`Boolean(${card})`), `native ${file} card`);
        await view(`(${card}).scrollIntoView({block:"nearest"})`);
        await until(() => view(`(${card})?.querySelector('img[data-advanced-thumbnail="${format}"]')?.naturalWidth === 192`), `native ${file} static PNG`);
      }
      assert.equal(await view('document.querySelectorAll("canvas").length'), 0);
    }
    await verifyNativeThumbnails(advancedPopup);
    await advancedPopup(
      "setTimeout(() => window.close(), 0); true",
      false,
      async () => !(await viewTarget("popup")),
    );
    await until(async () => !(await viewTarget("popup")), "advanced native Popup closure");
    await verifyNativeThumbnails(sidePanel);

    const images = filter("Images");
    await sidePanel(`(${images}).click()`);
    for (const angle of [0, 90, 180, 270]) {
      const frame = `document.querySelector('li > button[data-source-name="turn_angle_${angle}.png"]')`;
      await until(() => sidePanel(`Boolean(${frame})`), `native sequence frame ${angle}`);
      try {
        await until(() => sidePanel(`(() => {
          const card = ${frame};
          if (!card) return false;
          card.scrollIntoView({block:"nearest"});
          const image = card.querySelector('img[src^="blob:"]');
          return image?.complete === true && image.naturalWidth > 0 && image.naturalHeight > 0;
        })()`), `native validated frame ${angle}`);
      } catch (error) {
        console.error("Native frame diagnostics:", await sidePanel(`(() => {
          const card = ${frame};
          const image = card?.querySelector("img");
          return JSON.stringify({
            visibility: document.visibilityState,
            card: card?.parentElement?.innerText,
            bounds: card?.getBoundingClientRect().toJSON(),
            image: image ? { complete: image.complete, width: image.naturalWidth } : null,
          });
        })()`).catch(String));
        throw error;
      }
    }
    const sequences = filter("Frames");
    await until(() => sidePanel(`(${sequences})?.disabled === false`), "native Frames filter");
    await sidePanel(`(${sequences}).click()`);
    const rotation = '[...document.querySelectorAll("li > button")].find((button) => button.textContent.includes("turn_angle"))';
    await until(() => sidePanel(`Boolean(${rotation})`), "native rotation card");
    await sidePanel(`(${rotation}).click()`);
    await until(() => sidePanel(`document.querySelector('img[alt="Frame 1 / 4"]')?.complete === true`), "native sequence playback");
    await sidePanel(`document.querySelector('button[aria-label="Next frame"]').click()`);
    await until(() => sidePanel('document.body?.innerText.includes("Frame 2 / 4 · 90°") === true'), "native angular navigation");
    await sidePanel(`${switchButton}.click()`, true);
    await until(() => sidePanel(`${switchButton}?.getAttribute("aria-checked") === "false" && !document.querySelector("img[data-advanced-thumbnail], input[type=range]")`), "native OFF clears the sequence");

    // A new images-only inspection must not expose model/texture/font controls,
    // including through the expanded list. The OFF picker remains editable.
    const picker = 'document.querySelector("[data-discovery-scope]")';
    await until(() => sidePanel(`${picker}?.disabled === false`), "OFF scope picker restored");
    for (const [index, checked] of [[0, true], [1, false], [2, false]]) {
      const input = `${picker}.querySelectorAll("input")[${index}]`;
      if (await sidePanel(`${input}.checked !== ${checked}`))
        await sidePanel(`${input}.click()`);
      await until(() => sidePanel(`${input}.checked === ${checked}`), "scope checkbox updated");
    }
    await until(() => sidePanel(`[...${picker}.querySelectorAll("input")].map(input => input.checked).join(",") === "true,false,false"`), "images-only scope");
    await sidePanel(`${switchButton}.click()`, true);
    await until(() => sidePanel('Boolean(document.querySelector("[data-asset-filters]"))'), "images-only filters");
    assert.equal(await sidePanel(`${picker} === null`), true);
    const expand = 'document.querySelector("[data-asset-filters] button[aria-expanded=false]")';
    if (await sidePanel(`Boolean(${expand})`)) {
      await sidePanel(`${expand}.click()`);
      await until(() => sidePanel('Boolean(document.querySelector("[data-asset-filters] button[aria-expanded=true]"))'), "expanded scope categories");
    }
    const categories = await sidePanel('[...document.querySelectorAll("[data-asset-filters] button")].map(button => button.textContent.trim()).filter(Boolean)');
    assert.deepEqual(categories, ["All", "Images", "GIFs", "SVG", "Frames"]);
    await sidePanel(`${switchButton}.click()`, true);
    await until(() => sidePanel(`${picker}?.disabled === false`), "scope restored after stopping images-only inspection");

    const { product } = await cdp.send("Browser.getVersion");
    await browser.close();
    return { product, productionManifest: true, toolbarPopup: true, dockedSidePanel: true,
      sharedDetection: true, popupClosed: true, tabSwitchCleared: true, crossOriginStopped: true, advancedThumbnails: true, sequenceNavigation: true };
  } finally {
    await context?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
