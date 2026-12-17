import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const EXTENSION_DIR = resolve(".output/chrome-mv3");
const EVIDENCE_PATH = resolve(".output/cross-origin-chromium-evidence.json");

const PNG_16X16 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGMUbDvHQApgIkn1qIZRDUNKAwB2FQGFDvV1tAAAAABJRU5ErkJggg==",
  "base64",
);
const SAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#1186ce"/></svg>',
  "utf8",
);
const UNSAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script><rect width="16" height="16" onclick="alert(1)"/></svg>',
  "utf8",
);

function startServer(handler) {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer(handler);
    server.once("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectServer(new Error("Invalid server address"));
        return;
      }
      resolveServer({
        port: address.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function startMultiOriginFixtures() {
  const corsServer = await startServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://cors.localhost").pathname;
    if (pathname === "/cors-ok.png") {
      res.writeHead(200, {
        "content-type": "image/png",
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end(PNG_16X16);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const cdn1Server = await startServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://cdn1.localhost").pathname;
    if (pathname === "/valid-1.png" || pathname === "/valid-2.png") {
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "no-store",
      });
      res.end(PNG_16X16);
      return;
    }
    if (pathname === "/safe.svg") {
      res.writeHead(200, {
        "content-type": "image/svg+xml",
        "cache-control": "no-store",
      });
      res.end(SAFE_SVG);
      return;
    }
    if (pathname === "/malicious.svg") {
      res.writeHead(200, {
        "content-type": "image/svg+xml",
        "cache-control": "no-store",
      });
      res.end(UNSAFE_SVG);
      return;
    }
    if (pathname === "/masquerade.png") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("<!doctype html><html><body>not an image</body></html>");
      return;
    }
    if (pathname === "/bad-sig.png") {
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "no-store",
      });
      res.end("corrupt-png-bytes");
      return;
    }
    if (pathname === "/forbidden.png") {
      res.writeHead(403, {
        "content-type": "text/plain",
        "access-control-allow-origin": "*",
      });
      res.end("forbidden");
      return;
    }
    if (pathname === "/redirect.png") {
      res.writeHead(302, {
        location: "/valid-1.png",
        "access-control-allow-origin": "*",
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const cdn2Server = await startServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://cdn2.localhost").pathname;
    if (pathname === "/banner-1.png" || pathname === "/banner-2.png") {
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "no-store",
      });
      res.end(PNG_16X16);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const primaryServer = await startServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/local.png") {
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "no-store",
      });
      res.end(PNG_16X16);
      return;
    }
    if (pathname === "/") {
      const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Multi-Origin Asset QA</title></head>
<body>
  <img src="/local.png" width="16" height="16" alt="local">
  <img src="http://cors.localhost:${corsServer.port}/cors-ok.png" width="16" height="16" alt="cors">
  <img src="http://cdn1.localhost:${cdn1Server.port}/valid-1.png?sig=secret-1" width="16" height="16" alt="cdn1-a">
  <img src="http://cdn1.localhost:${cdn1Server.port}/valid-2.png?sig=secret-2" width="16" height="16" alt="cdn1-b">
  <img src="http://cdn1.localhost:${cdn1Server.port}/safe.svg" width="16" height="16" alt="cdn1-svg">
  <img src="http://cdn1.localhost:${cdn1Server.port}/malicious.svg" width="16" height="16" alt="cdn1-bad-svg">
  <img src="http://cdn1.localhost:${cdn1Server.port}/masquerade.png" width="16" height="16" alt="cdn1-html">
  <img src="http://cdn1.localhost:${cdn1Server.port}/bad-sig.png" width="16" height="16" alt="cdn1-corrupt">
  <img src="http://cdn1.localhost:${cdn1Server.port}/forbidden.png" width="16" height="16" alt="cdn1-403">
  <img src="http://cdn1.localhost:${cdn1Server.port}/redirect.png" width="16" height="16" alt="cdn1-302">
  <img src="http://cdn2.localhost:${cdn2Server.port}/banner-1.png?token=abc" width="16" height="16" alt="cdn2-a">
  <img src="http://cdn2.localhost:${cdn2Server.port}/banner-2.png?token=def" width="16" height="16" alt="cdn2-b">
</body>
</html>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  return {
    primaryOrigin: `http://127.0.0.1:${primaryServer.port}`,
    corsPort: corsServer.port,
    cdn1Port: cdn1Server.port,
    cdn2Port: cdn2Server.port,
    async close() {
      await Promise.all([
        primaryServer.close(),
        corsServer.close(),
        cdn1Server.close(),
        cdn2Server.close(),
      ]);
    },
  };
}

async function launchExtensionHarness(primaryOrigin, grantedHostPermissions) {
  const scratch = mkdtempSync(resolve(tmpdir(), "frillens-cors-qa-"));
  const extension = resolve(scratch, "extension");
  cpSync(EXTENSION_DIR, extension, { recursive: true });
  const manifestPath = resolve(extension, "manifest.json");
  const testManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  // Only test-harness loopback hosts; production bundle JS is completely unmodified.
  testManifest.host_permissions = grantedHostPermissions;
  writeFileSync(manifestPath, JSON.stringify(testManifest));

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const context = await chromium.launchPersistentContext(
    resolve(scratch, "profile"),
    {
      headless: false,
      ...(executablePath ? { executablePath } : { channel: "chromium" }),
      args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    },
  );
  const worker =
    context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const workerUrl = new URL(worker.url());
  const extensionOrigin =
    workerUrl.origin === "null"
      ? `chrome-extension://${workerUrl.host}`
      : workerUrl.origin;

  const website = context.pages()[0];
  await website.goto(`${primaryOrigin}/`, { waitUntil: "networkidle" });

  const bootstrap = await context.newPage();
  await bootstrap.goto(`${extensionOrigin}/sidepanel.html`);
  const websiteWindow = await worker.evaluate(
    async (url) => (await chrome.tabs.query({ url }))[0].windowId,
    `${primaryOrigin}/*`,
  );

  async function createDetachedView(name) {
    const created = context.waitForEvent("page");
    await bootstrap.evaluate(
      (url) => chrome.windows.create({ url }),
      `${extensionOrigin}/${name}.html`,
    );
    const view = await created;
    await view.waitForLoadState();
    const errors = [];
    view.on("pageerror", (error) => errors.push(error.message));
    await view.addInitScript(
      ({ windowId }) => {
        if (!globalThis.chrome?.tabs?.query) return;
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (filter) => {
          if (!filter.currentWindow) return query(filter);
          const { currentWindow: _currentWindow, ...rest } = filter;
          return query({ ...rest, windowId });
        };
      },
      { windowId: websiteWindow },
    );
    return { view, errors, name };
  }

  const popup = await createDetachedView("popup");
  const sidepanel = await createDetachedView("sidepanel");
  await bootstrap.close();
  await website.bringToFront();

  for (const surface of [popup, sidepanel]) {
    await surface.view.goto(`${extensionOrigin}/${surface.name}.html`);
    await surface.view
      .getByRole("switch")
      .and(surface.view.locator("button:enabled"))
      .waitFor();
  }

  return {
    context,
    worker,
    website,
    popup,
    sidepanel,
    async close() {
      await context.close().catch(() => {});
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

async function run() {
  assert.ok(
    existsSync(resolve(EXTENSION_DIR, "manifest.json")),
    "Missing unpacked production build at .output/chrome-mv3 (run pnpm build first)",
  );
  const fixtures = await startMultiOriginFixtures();
  const evidence = {
    timestamp: new Date().toISOString(),
    fixtures: {
      primary: fixtures.primaryOrigin,
      cors: `http://cors.localhost:${fixtures.corsPort}`,
      cdn1: `http://cdn1.localhost:${fixtures.cdn1Port}`,
      cdn2: `http://cdn2.localhost:${fixtures.cdn2Port}`,
    },
    scenarios: {},
  };

  try {
    // Scenario 1: Production unpacked extension with NO CDN host permissions granted.
    // Verifies real Chromium CORS failure detection, grouped Host Access UI under Safe mode,
    // safe hostname display (no query/token leak), and canonical counters across Popup & Side Panel.
    const ungranted = await launchExtensionHarness(fixtures.primaryOrigin, [
      "http://127.0.0.1/*",
    ]);
    try {
      await ungranted.popup.view
        .getByRole("switch")
        .evaluate((node) => node.click());
      for (const { view, errors } of [ungranted.popup, ungranted.sidepanel]) {
        await view.getByText("12 detected", { exact: true }).waitFor({
          timeout: 15_000,
        });
        await view.getByText("2 verified", { exact: true }).waitFor();
        const awaitingBtn = view.getByRole("button", {
          name: /8 awaiting access/,
        });
        await awaitingBtn.waitFor({ timeout: 15_000 });

        // Safe mode stays ON by default.
        const safeBtn = view.getByRole("button", { name: "Safe", exact: true });
        assert.equal(await safeBtn.getAttribute("aria-pressed"), "true");

        // Compact summary starts collapsed by default with no verbose headings.
        assert.equal(await awaitingBtn.getAttribute("aria-expanded"), "false");
        const bodyTextCollapsed = await view.locator("main").innerText();
        assert.ok(
          !bodyTextCollapsed.includes("Image access required"),
          "Removed verbose heading must not appear",
        );
        assert.ok(
          !bodyTextCollapsed.includes("awaiting verification"),
          "Removed verbose awaiting summary must not appear",
        );
        assert.ok(
          !bodyTextCollapsed.includes("Manage host access"),
          "Manage host access must live in overflow menu",
        );

        // Measure search input position before expanding popover to assert zero layout shift.
        const searchBoxBefore = await view
          .getByRole("searchbox")
          .boundingBox();
        assert.ok(searchBoxBefore, "Search input should be visible");

        await awaitingBtn.click();
        assert.equal(await awaitingBtn.getAttribute("aria-expanded"), "true");

        const searchBoxAfter = await view
          .getByRole("searchbox")
          .boundingBox();
        assert.equal(
          searchBoxAfter?.y,
          searchBoxBefore.y,
          "Expanding host list must not shift search bar",
        );

        // Wait for both CDN hosts to appear with compact sanitized labels and counts.
        const hostPopover = view.getByRole("region", { name: "Host access" });
        await hostPopover.getByTitle("http://cdn1.localhost").waitFor();
        await hostPopover.getByTitle("http://cdn2.localhost").waitFor();

        // Ensure signed query parameters and verbose status strings never appear.
        const panelText = await hostPopover.innerText();
        assert.ok(!panelText.includes("secret-1"), "Must not expose query params");
        assert.ok(!panelText.includes("token=abc"), "Must not expose tokens");
        assert.ok(
          !panelText.includes("Awaiting verification"),
          "Must not show repeated Awaiting verification labels",
        );

        // Same-origin and CORS-enabled cross-origin images are visible in Safe mode.
        await view
          .locator('li > button[data-source-name="local.png"]')
          .waitFor();
        await view
          .locator('li > button[data-source-name="cors-ok.png"]')
          .waitFor();
        assert.deepEqual(errors, []);
      }

      // Verify clicking Allow invokes chrome.permissions.request with exact origin pattern.
      const requestedOrigins = [];
      await ungranted.popup.view.evaluate(() => {
        window.__requestedHostOrigins = [];
        chrome.permissions.request = async (req) => {
          window.__requestedHostOrigins.push(...(req?.origins ?? []));
          return false; // Simulate user denial in automated test harness.
        };
      });
      await ungranted.popup.view
        .getByRole("region", { name: "Host access" })
        .locator("li")
        .filter({ hasText: "http://cdn1.localhost" })
        .getByRole("button", { name: /Allow/ })
        .evaluate((node) => node.click());
      await ungranted.popup.view
        .locator('[role="status"]')
        .filter({ hasText: "Permission denied" })
        .first()
        .waitFor({ state: "attached" });
      requestedOrigins.push(
        ...(await ungranted.popup.view.evaluate(
          () => window.__requestedHostOrigins,
        )),
      );
      assert.deepEqual(requestedOrigins, ["http://cdn1.localhost/*"]);
      evidence.scenarios.ungrantedMultiCdnSafeMode = {
        passed: true,
        requestedOrigins,
        note: "Real Chromium CORS read failures detected; compact collapsed summary, zero layout shift on expand, and exact-origin request verified with mocked denial.",
      };
    } finally {
      await ungranted.close();
    }

    // Scenario 2: Real Chromium with http://cdn1.localhost/* granted (simulating existing/approved host permission)
    // and http://cdn2.localhost/* ungranted.
    // Verifies automatic permission reuse, real byte-level validation in Worker/WASM, Safe mode auto-appearance,
    // and strict rejection of HTML masquerade, corrupt PNG signature, malicious SVG, HTTP 403, and HTTP 302.
    const grantedCdn1 = await launchExtensionHarness(fixtures.primaryOrigin, [
      "http://127.0.0.1/*",
      "http://cdn1.localhost/*",
    ]);
    try {
      await grantedCdn1.popup.view
        .getByRole("switch")
        .evaluate((node) => node.click());

      for (const { view, errors } of [
        grantedCdn1.popup,
        grantedCdn1.sidepanel,
      ]) {
        await view.getByText("12 detected", { exact: true }).waitFor({
          timeout: 15_000,
        });
        await view.getByText("5 verified", { exact: true }).waitFor({
          timeout: 15_000,
        });
        const awaitingBtn = view.getByRole("button", {
          name: /2 awaiting access/,
        });
        await awaitingBtn.waitFor();
        assert.equal(await awaitingBtn.getAttribute("aria-expanded"), "false");

        // Expand popover: only cdn2.localhost still awaits access; cdn1.localhost was automatically verified!
        await awaitingBtn.click();
        const hostPopover = view.getByRole("region", { name: "Host access" });
        await hostPopover.getByTitle("http://cdn2.localhost").waitFor();
        const panelText = await hostPopover.innerText();
        assert.ok(
          !panelText.includes("http://cdn1.localhost"),
          "Granted CDN 1 should not remain in awaiting access list",
        );
        // Close popover via Escape.
        await view.keyboard.press("Escape");
        assert.equal(await awaitingBtn.getAttribute("aria-expanded"), "false");

        // Verify overflow menu exposes Manage host access with granted host.
        await view.getByRole("button", { name: "More options" }).click();
        await view
          .getByRole("menuitem", { name: /Manage host access/ })
          .click();
        const manageSection = view.getByRole("region", {
          name: "Manage host access",
        });
        await manageSection.getByTitle("http://cdn1.localhost/*").waitFor();
        await manageSection.getByRole("button", { name: "Close" }).click();

        // Valid CDN 1 images + safe SVG appear automatically in Safe mode!
        for (const name of [
          "local.png",
          "cors-ok.png",
          "valid-1.png",
          "valid-2.png",
          "safe.svg",
        ]) {
          await view
            .locator(`li > button[data-source-name="${name}"]`)
            .waitFor();
        }
        // Unsafe payloads from authorized CDN 1 MUST remain hidden in Safe mode!
        for (const unsafeName of [
          "masquerade.png",
          "bad-sig.png",
          "malicious.svg",
          "forbidden.png",
          "redirect.png",
        ]) {
          assert.equal(
            await view
              .locator(`li > button[data-source-name="${unsafeName}"]`)
              .count(),
            0,
            `${unsafeName} must not appear in Safe mode`,
          );
        }
        assert.deepEqual(errors, []);
      }

      evidence.scenarios.grantedCdn1ReuseAndSecurity = {
        passed: true,
        verifiedCount: 5,
        awaitingAccessCount: 2,
        blockedInSafeMode: [
          "masquerade.png",
          "bad-sig.png",
          "malicious.svg",
          "forbidden.png",
          "redirect.png",
        ],
      };
    } finally {
      await grantedCdn1.close();
    }

    mkdirSync(resolve(".output"), { recursive: true });
    writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(
      `Cross-origin Chromium Browser QA passed! Evidence written to ${EVIDENCE_PATH}`,
    );
  } finally {
    await fixtures.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
