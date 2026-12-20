import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  const consoleErrors = [];
  const onEvent = (event) => {
    if (event.sessionId !== sessionId) return;
    const message = JSON.parse(event.message);
    if (message.method === "Runtime.exceptionThrown") {
      consoleErrors.push(message.params.exceptionDetails.exception?.description ??
        message.params.exceptionDetails.text);
    }
    if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params.type)) {
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
    }
    if (consoleErrors.length > 30) consoleErrors.shift();
  };
  cdp.on("Target.receivedMessageFromTarget", onEvent);
  cdp.on("Target.detachedFromTarget", ({ sessionId: detached }) => {
    if (detached === sessionId) cdp.off("Target.receivedMessageFromTarget", onEvent);
  });

  // Browser-managed extension surfaces are outside Playwright's Page model.
  async function send(method, params, description, completedAfterClosure) {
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
        message: JSON.stringify({ id: requestId, method, params }),
      });
      // A successful close can destroy the target before it sends a reply.
      const result = await until(async () => {
        if (reply) return { reply };
        if (completedAfterClosure && await completedAfterClosure()) {
          return { completed: true };
        }
        return undefined;
      }, description);
      if (result.completed) return undefined;
      assert.equal(result.reply.error, undefined, description);
      return result.reply.result;
    } finally {
      cdp.off("Target.receivedMessageFromTarget", onReply);
    }
  }
  await send("Runtime.enable", {}, "attach native console");
  const evaluate = async (expression, userGesture = false, completedAfterClosure) => {
    const result = await send(
      "Runtime.evaluate",
      { expression, userGesture, returnByValue: true },
      expression,
      completedAfterClosure,
    );
    assert.equal(result?.exceptionDetails, undefined, expression);
    return result?.result.value;
  };
  return Object.assign(evaluate, {
    consoleErrors,
    screenshot: async (path) => {
      const { data } = await send("Page.captureScreenshot", { fromSurface: true }, "native screenshot");
      writeFileSync(path, Buffer.from(data, "base64"));
    },
  });
}

export async function verifyNativeQuickViews(extension, primaryOrigin, secondaryOrigin, recorder) {
  const directory = mkdtempSync(join(tmpdir(), "frillens-native-"));
  let context;
  let website;
  let worker;
  let browser;
  const views = new Map();
  const requests = [];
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
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const cdp = await browser.newBrowserCDPSession();
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
    assert.ok(!("devtools_page" in manifest));
    assert.ok(!("host_permissions" in manifest), "Native run uses the production manifest without test grants");
    const extensionId = new URL(worker.url()).hostname;
    website = context.pages()[0];
    website.on("response", (response) => {
      const { origin, pathname } = new URL(response.url());
      requests.push({ url: origin + pathname, status: response.status(), type: response.request().resourceType() });
      if (requests.length > 100) requests.shift();
    });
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
    views.set("popup", popup);
    const switchButton = 'document.querySelector("[role=switch]")';
    await until(() => popup(`${switchButton}?.disabled === false`), "Popup detection control");
    const source = 'document.body?.innerText.includes("fixture.png") === true';
    assert.equal(await popup(`${switchButton}.getAttribute("aria-checked")`), "false");
    const idleGuide = 'Boolean(document.querySelector("[data-detection-empty]"))';
    const scopePicker = 'document.querySelector("[data-discovery-scope]")';
    await until(() => popup(idleGuide), "OFF guide");
    assert.equal(await popup(`${scopePicker} === null`), true);
    await popup.screenshot(recorder.screenshotPath("native-popup-off.png")).catch(() => {});
    await popup(`${switchButton}.click()`, true);
    await until(() => popup(source), "Popup verified asset discovery using activeTab");
    const safeButton = '[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Safe")';
    assert.equal(await popup(`(${safeButton})?.getAttribute("aria-pressed")`), "true");
    // The advanced fixture below observes a real model response and checks Safe admission.
    assert.equal(await popup(idleGuide), false);
    assert.equal(await popup(`${scopePicker} === null`), true);

    assert.ok(!(await viewTarget("sidepanel")), "Side Panel must not already be open");
    await popup(
      'document.querySelector(\'button[aria-label="Open side panel"]\').click()',
      true,
      async () => Boolean(await viewTarget("sidepanel")) && !(await viewTarget("popup")),
    );
    const panelTarget = await until(() => viewTarget("sidepanel"), "native docked Side Panel");
    const sidePanel = await attachView(cdp, panelTarget.targetId);
    views.set("sidepanel", sidePanel);
    await until(async () => !(await viewTarget("popup")), "native Popup closure");
    views.delete("popup");
    // CDP may expose the Side Panel target before its document and React UI
    // have mounted. Wait for readiness without treating an absent body as success.
    await until(() => sidePanel(`${switchButton}?.disabled === false`), "native Side Panel detection control");
    await until(() => sidePanel(source), "shared detection and Side Panel assets");
    assert.equal(await sidePanel(idleGuide), false);
    assert.equal(await sidePanel(`${scopePicker} === null`), true);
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
    views.set("popup", advancedPopup);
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
      ["Frames", '[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Frames")'],
    ]);
    const filter = (label) => {
      const expression = filters.get(label);
      assert.ok(expression, "Unknown native fixture filter");
      return expression;
    };
    async function verifyNativeThumbnails(view) {
      await until(() => view('document.visibilityState === "visible"'), "native surface visibility");
      await until(() => view(`Boolean(${safeButton})`), "native Safe control");
      for (const [category, file, format] of [
        ["3D", "fixture.glb", "glb"],
        ["Textures", "fixture.hdr", "hdr"],
        ["Textures", "fixture.ktx2", "ktx2"],
        ["Fonts", "fixture.woff2", "woff2"],
      ]) {
        const safe = format === "glb";
        if (await view(`(${safeButton}).getAttribute("aria-pressed") !== "${safe}"`))
          await view(`(${safeButton}).click()`);
        await until(() => view(`(${safeButton}).getAttribute("aria-pressed") === "${safe}"`), `native Safe state for ${format}`);
        const control = filter(category);
        await until(() => view(`(${control})?.disabled === false`), `native ${category} filter`);
        await view(`(${control}).click()`);
        // Render only the fixture under assertion in the one-job thumbnail lane.
        const search = 'document.querySelector("input[type=search]")';
        await view(`(() => {
          const input = ${search};
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "${file}");
          input.dispatchEvent(new Event("input", { bubbles: true }));
        })()`);
        const card = `document.querySelector('li > button[data-source-name="${file}"]')`;
        await until(() => view(`Boolean(${card})`), `native ${file} card`);
        await view(`(${card}).scrollIntoView({block:"nearest"})`);
        if (safe) {
          await until(() => view(`(${card}).parentElement.innerText.includes("Structural")`), "native Structural trust label");
          assert.equal(await view(`(${card}).parentElement.querySelector('input[type=checkbox]')?.disabled`), true);
        }
        await until(() => view(`(${card})?.querySelector('img[data-advanced-thumbnail="${format}"]')?.naturalWidth === 192`), `native ${file} static PNG`);
      }
      await view(`(() => {
        const input = document.querySelector('input[type="search"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      assert.equal(await view('document.querySelectorAll("canvas").length'), 0);
    }
    await verifyNativeThumbnails(advancedPopup);
    await advancedPopup(
      "setTimeout(() => window.close(), 0); true",
      false,
      async () => !(await viewTarget("popup")),
    );
    await until(async () => !(await viewTarget("popup")), "advanced native Popup closure");
    views.delete("popup");
    await website.bringToFront();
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

    // A legacy saved category preference must not narrow a new activation.
    await until(() => sidePanel(idleGuide), "Side Panel OFF guide restored");
    assert.equal(await sidePanel(`${scopePicker} === null`), true);
    await sidePanel.screenshot(recorder.screenshotPath("native-sidepanel-off.png")).catch(() => {});
    await worker.evaluate(() => chrome.storage.session.set({ "quick-discovery-preference": 1 }));
    await sidePanel(`${switchButton}.click()`, true);
    await until(() => sidePanel('Boolean(document.querySelector("[data-asset-filters]"))'), "all-category filters");
    assert.equal(await sidePanel(idleGuide), false);
    assert.equal(await sidePanel(`${scopePicker} === null`), true);
    const activeScope = await worker.evaluate(async () => {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      const key = `quick-discovery-scope:${active.id}`;
      const values = await chrome.storage.session.get(key);
      return values[key];
    });
    assert.equal(activeScope, 13, "New ON includes images, models/textures and fonts");
    const expand = 'document.querySelector("[data-asset-filters] button[aria-expanded=false]")';
    if (await sidePanel(`Boolean(${expand})`)) {
      await sidePanel(`${expand}.click()`);
      await until(() => sidePanel('Boolean(document.querySelector("[data-asset-filters] button[aria-expanded=true]"))'), "expanded categories");
    }
    const categories = await sidePanel('[...document.querySelectorAll("[data-asset-filters] button")].map(button => button.textContent.trim()).filter(Boolean)');
    assert.deepEqual(categories, ["All", "Images", "GIFs", "SVG", "3D", "Textures", "Materials", "Fonts", "Frames", "Colors"]);
    await sidePanel(`${switchButton}.click()`, true);
    await until(() => sidePanel(idleGuide), "OFF guide restored after all-category inspection");

    const { product } = await cdp.send("Browser.getVersion");
    return { product, productionManifest: true, toolbarPopup: true, dockedSidePanel: true,
      sharedDetection: true, popupClosed: true, tabSwitchCleared: true, crossOriginStopped: true, advancedThumbnails: true, sequenceNavigation: true };
  } catch (error) {
    const snapshot = await Promise.all([...views].map(async ([name, view]) => {
      const state = await view(`({
        visibility: document.visibilityState,
        ready: document.readyState,
        detection: document.querySelector("[role=switch]")?.getAttribute("aria-checked"),
        filters: document.querySelector("[data-asset-filters]")?.innerText,
        search: document.querySelector("input[type=search]")?.value,
        assets: [...document.querySelectorAll("li > button[data-source-name]")].slice(0, 30).map(button => ({
          name: button.dataset.sourceName, text: button.parentElement.innerText,
          width: button.querySelector("img")?.naturalWidth,
          bounds: button.getBoundingClientRect().toJSON(),
        })),
      })`).catch(String);
      await view.screenshot(recorder.screenshotPath(`native-${name}-failure.png`)).catch(() => {});
      return { name, state, consoleErrors: view.consoleErrors };
    }));
    const tabs = await worker?.evaluate(async () =>
      (await chrome.tabs.query({ active: true })).map(({ id, windowId, url, status }) => ({
        id, windowId, status, url: url ? new URL(url).origin + new URL(url).pathname : undefined,
      })),
    ).catch(String);
    const document = await website?.evaluate(() => ({
      origin: location.origin,
      path: location.pathname,
      timeOrigin: performance.timeOrigin,
      visibility: document.visibilityState,
    })).catch(String);
    recorder.writeDiagnostic("native-browser-state.json", { tabs, document, surfaces: snapshot, requests });
    throw error;
  } finally {
    await browser?.close().catch(() => {});
    await context?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
