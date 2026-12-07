import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

const EXTENSION_DIR = resolve(".output/chrome-mv3");
const EVIDENCE_PATH = resolve(".output/video-chromium-evidence.json");

function requireFfmpeg() {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
  execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
}

function ffprobeAndDecode(filePath) {
  execFileSync(
    "ffmpeg",
    ["-v", "error", "-xerror", "-i", filePath, "-f", "null", "-"],
    { stdio: "pipe" },
  );
  const raw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=format_name,duration:stream=codec_type,codec_name,width,height",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(raw);
  return {
    formatName: parsed.format?.format_name ?? "",
    duration: Number.parseFloat(parsed.format?.duration ?? "0"),
    streams: (parsed.streams ?? []).map((s) => ({
      codecType: s.codec_type ?? "",
      codecName: s.codec_name ?? "",
      ...(s.width ? { width: s.width } : {}),
      ...(s.height ? { height: s.height } : {}),
    })),
  };
}

function buildVideoFixtures(workDir) {
  // 1. HLS MPEG-TS VOD (2 quality variants in master playlist)
  const hlsLowDir = join(workDir, "hls-low");
  const hlsHighDir = join(workDir, "hls-high");
  const dashDir = join(workDir, "dash");
  for (const d of [hlsLowDir, hlsHighDir, dashDir]) {
    execFileSync("mkdir", ["-p", d]);
  }

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=160x120:rate=25",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2:sample_rate=44100",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "baseline",
      "-g",
      "25",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-hls_time",
      "1",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      join(hlsLowDir, "seg_%03d.ts"),
      join(hlsLowDir, "index.m3u8"),
    ],
    { stdio: "pipe" },
  );

  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=320x240:rate=25",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:duration=2:sample_rate=44100",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "baseline",
      "-g",
      "25",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-hls_time",
      "1",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      join(hlsHighDir, "seg_%03d.ts"),
      join(hlsHighDir, "index.m3u8"),
    ],
    { stdio: "pipe" },
  );

  // 2. DASH fMP4 VOD (separate video + audio)
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=2:size=320x240:rate=25",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=520:duration=2:sample_rate=44100",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-profile:v",
      "baseline",
      "-g",
      "25",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-f",
      "dash",
      "-seg_duration",
      "1",
      "-use_template",
      "1",
      "-use_timeline",
      "0",
      "-init_seg_name",
      "init-$RepresentationID$.m4s",
      "-media_seg_name",
      "chunk-$RepresentationID$-$Number%05d$.m4s",
      join(dashDir, "manifest.mpd"),
    ],
    { stdio: "pipe" },
  );

  const routes = new Map();
  const addDir = (dir, prefix) => {
    for (const file of readdirSync(dir)) {
      const content = readFileSync(join(dir, file));
      const mime = file.endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl"
        : file.endsWith(".mpd")
          ? "application/dash+xml"
          : file.endsWith(".ts")
            ? "video/mp2t"
            : "video/mp4";
      routes.set(`${prefix}/${file}`, { content, mime });
    }
  };
  addDir(hlsLowDir, "/hls/low");
  addDir(hlsHighDir, "/hls/high");
  addDir(dashDir, "/dash");
  routes.set("/dash/opaque-manifest", routes.get("/dash/manifest.mpd"));

  const masterPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=160x120,CODECS="avc1.42e01e,mp4a.40.2"',
    "/hls/low/index.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.42e01e,mp4a.40.2"',
    "/hls/high/index.m3u8",
  ].join("\n");
  routes.set("/hls/opaque-master", {
    content: Buffer.from(masterPlaylist, "utf8"),
    mime: "application/vnd.apple.mpegurl",
  });

  const encryptedPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    '#EXT-X-KEY:METHOD=AES-128,URI="/hls/key.bin"',
    "#EXTINF:1.0,",
    "/hls/low/seg_000.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  routes.set("/hls/opaque-encrypted", {
    content: Buffer.from(encryptedPlaylist, "utf8"),
    mime: "application/vnd.apple.mpegurl",
  });

  const livePlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:1",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXTINF:1.0,",
    "/hls/low/seg_000.ts",
    "#EXTINF:1.0,",
    "/hls/low/seg_001.ts",
  ].join("\n");
  routes.set("/hls/live.m3u8", {
    content: Buffer.from(livePlaylist, "utf8"),
    mime: "application/vnd.apple.mpegurl",
  });

  routes.set("/api/analytics", {
    content: Buffer.from('{"event":"play","streamId":42}', "utf8"),
    mime: "application/json",
  });

  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>FrilLens Video E2E Fixture</title></head>
  <body>
    <h1>FrilLens Video E2E Fixture</h1>
    <video id="mse-player" muted playsinline></video>
    <script>
      if (typeof MediaSource !== "undefined") {
        const ms = new MediaSource();
        document.getElementById("mse-player").src = URL.createObjectURL(ms);
      }
      Promise.all([
        fetch("/hls/opaque-master").then((r) => r.text()),
        fetch("/dash/opaque-manifest").then((r) => r.text()),
        fetch("/hls/opaque-encrypted").then((r) => r.text()),
        fetch("/hls/live.m3u8").then((r) => r.text()),
        fetch("/api/analytics").then((r) => r.text()),
      ]).then(() => {
        document.body.dataset.videoFixtureReady = "true";
      });
    </script>
  </body>
</html>`;
  routes.set("/video-fixture.html", {
    content: Buffer.from(html, "utf8"),
    mime: "text/html; charset=utf-8",
  });

  return routes;
}

async function main() {
  requireFfmpeg();
  assert.ok(
    existsSync(join(EXTENSION_DIR, "manifest.json")),
    `Built Quick extension not found at ${EXTENSION_DIR}. Run pnpm exec wxt zip first.`,
  );

  const workDir = mkdtempSync(join(tmpdir(), "frillens-video-e2e-"));
  const testExtensionDir = join(workDir, "extension");
  cpSync(EXTENSION_DIR, testExtensionDir, { recursive: true });
  const testManifestPath = join(testExtensionDir, "manifest.json");
  const testManifest = JSON.parse(readFileSync(testManifestPath, "utf8"));
  testManifest.host_permissions = ["http://frillens-e2e.test/*"];
  writeFileSync(testManifestPath, JSON.stringify(testManifest));

  const userDataDir = join(workDir, "profile");
  const downloadDir = join(workDir, "downloads");
  execFileSync("mkdir", ["-p", downloadDir]);
  const routes = buildVideoFixtures(workDir);

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const entry = routes.get(pathname);
    if (!entry) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": entry.mime,
      "Content-Length": String(entry.content.byteLength),
      "Cache-Control": "no-store",
    });
    res.end(entry.content);
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://frillens-e2e.test:${address.port}`;

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: "chromium",
    args: [
      `--disable-extensions-except=${testExtensionDir}`,
      `--load-extension=${testExtensionDir}`,
      "--host-resolver-rules=MAP frillens-e2e.test 127.0.0.1",
      "--no-first-run",
      "--no-default-browser-check",
    ],
    acceptDownloads: true,
    downloadsPath: downloadDir,
  });

  const workerUrls = [];
  const consoleErrors = [];

  try {
    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent("serviceworker");
    const extensionId = new URL(sw.url()).host;

    const website = context.pages()[0] ?? (await context.newPage());
    await website.goto(`${baseUrl}/video-fixture.html`);
    await website.locator('body[data-video-fixture-ready="true"]').waitFor();

    const websiteWindow = await sw.evaluate(
      async (url) => (await chrome.tabs.query({ url }))[0]?.windowId ?? null,
      `${baseUrl}/*`,
    );
    assert.ok(websiteWindow !== null, "Fixture window ID must exist");

    // Open sidepanel.html in its own detached window and redirect currentWindow
    // lookup to websiteWindow (same pattern as scripts/verify-chromium-e2e.mjs).
    await context.addInitScript((winId) => {
      if (!location.href.startsWith("chrome-extension://")) return;
      Object.defineProperty(window, "showSaveFilePicker", {
        configurable: true,
        value: undefined,
      });
      if (globalThis.chrome?.tabs?.query) {
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (filter) => {
          if (!filter.currentWindow) return query(filter);
          const { currentWindow: _currentWindow, ...rest } = filter;
          return query({ ...rest, windowId: winId });
        };
      }
    }, websiteWindow);
    const sidePanelUrl = `chrome-extension://${extensionId}/sidepanel.html`;
    const [sidePanel] = await Promise.all([
      context.waitForEvent("page"),
      sw.evaluate(
        (url) =>
          chrome.windows.create({ url, type: "popup", width: 520, height: 820 }),
        sidePanelUrl,
      ),
    ]);
    await sidePanel.waitForLoadState("domcontentloaded");
    sidePanel.on("worker", (w) => workerUrls.push(w.url()));
    sidePanel.on("pageerror", (err) => consoleErrors.push(err.message));

    const toggle = sidePanel.getByRole("switch").first();
    await toggle.waitFor({ timeout: 15_000 });
    await toggle.and(sidePanel.locator("button:enabled")).waitFor({ timeout: 15_000 });
    if ((await toggle.getAttribute("aria-checked")) !== "true") {
      await toggle.click();
    }
    await sidePanel.getByRole("switch", { checked: true }).first().waitFor({ timeout: 15_000 });

    // Trigger observed HLS/DASH manifest fetches while Quick Mode is ON, then refresh scan
    await website.evaluate(async () => {
      await Promise.all([
        fetch("/hls/opaque-master").then((r) => r.text()),
        fetch("/dash/opaque-manifest").then((r) => r.text()),
        fetch("/hls/opaque-encrypted").then((r) => r.text()),
        fetch("/hls/live.m3u8").then((r) => r.text()),
      ]);
    });
    const refreshBtn = sidePanel.getByRole("button", { name: "Refresh assets", exact: true });
    await refreshBtn.waitFor({ timeout: 10_000 });
    await refreshBtn.click();

    // Wait for Video filter and discovered manifest cards
    const videoFilter = sidePanel.getByRole("button", { name: "Video", exact: true });
    try {
      await videoFilter.and(sidePanel.locator("button:enabled")).waitFor({ timeout: 8_000 });
    } catch (err) {
      const bodyText = await sidePanel.locator("body").innerText().catch(() => "");
      const resEntries = await website.evaluate(() =>
        performance.getEntriesByType("resource").map((r) => ({
          name: r.name,
          initiatorType: r.initiatorType,
          responseStatus: r.responseStatus,
        })),
      );
      throw new Error(
        `Video filter not enabled.\nResources: ${JSON.stringify(resEntries)}\nSidePanel text:\n${bodyText}\nOriginal: ${err.message}`,
      );
    }
    await videoFilter.click();

    // 1. Encrypted HLS must show protected notice and no active download button
    const encryptedCard = sidePanel.getByRole("button", { name: /opaque-encrypted\.hls/i }).first();
    await encryptedCard.waitFor({ timeout: 15_000 });
    await encryptedCard.click();
    await sidePanel
      .getByText("Protected or restricted media cannot be downloaded.", {
        exact: true,
      })
      .waitFor({ timeout: 10_000 });
    await sidePanel.getByRole("button", { name: "Close details", exact: true }).click();

    async function waitForNewChromeDownload(seenIds, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const items = await sw.evaluate(() => chrome.downloads.search({}));
        const completed = items.find(
          (item) => !seenIds.has(item.id) && item.state === "complete" && item.filename,
        );
        if (completed) {
          seenIds.add(completed.id);
          return completed;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const snapshot = await sw.evaluate(() => chrome.downloads.search({}));
      const panelText = await sidePanel.locator("body").innerText().catch(() => "");
      throw new Error(
        `Timed out waiting for chrome.downloads completion.\nDownloads: ${JSON.stringify(snapshot)}\nWorkers: ${JSON.stringify(workerUrls)}\nSidePanel:\n${panelText}`,
      );
    }

    const seenDownloadIds = new Set(
      (await sw.evaluate(() => chrome.downloads.search({}))).map((d) => d.id),
    );

    // 2. HLS master playlist: inspect variants, select variant, download via production Worker, ffprobe verify
    const hlsCard = sidePanel.getByRole("button", { name: /opaque-master\.hls/i }).first();
    await hlsCard.waitFor({ timeout: 15_000 });
    await hlsCard.click();

    const qualitySelect = sidePanel.locator("select").first();
    await qualitySelect.waitFor({ timeout: 15_000 });
    const optionCount = await qualitySelect.locator("option").count();
    assert.ok(optionCount >= 2, `Expected >=2 HLS variants, got ${optionCount}`);

    await sidePanel
      .getByRole("button", { name: "Download", exact: true })
      .and(sidePanel.locator("button:enabled"))
      .first()
      .click();
    const hlsDownload = await waitForNewChromeDownload(seenDownloadIds);
    const hlsProbe = ffprobeAndDecode(hlsDownload.filename);
    assert.ok(hlsProbe.formatName.includes("mp4"), `Expected mp4, got ${hlsProbe.formatName}`);
    assert.ok(hlsProbe.streams.some((s) => s.codecType === "video"), "HLS output must have video");
    assert.ok(hlsProbe.streams.some((s) => s.codecType === "audio"), "HLS output must have audio");
    await sidePanel.getByRole("button", { name: "Close details", exact: true }).click();

    // 3. DASH fMP4 VOD: dual-track video + audio muxing via production Worker, ffprobe verify
    const dashCard = sidePanel.getByRole("button", { name: /opaque-manifest\.dash/i }).first();
    try {
      await dashCard.waitFor({ timeout: 5_000 });
    } catch (err) {
      await sidePanel.getByRole("button", { name: "All", exact: true }).click().catch(() => {});
      const panelText = await sidePanel.locator("body").innerText().catch(() => "");
      const resEntries = await website.evaluate(() =>
        performance.getEntriesByType("resource").map((r) => ({
          name: r.name,
          initiatorType: r.initiatorType,
          responseStatus: r.responseStatus,
          contentType: r.contentType,
        })),
      );
      throw new Error(`DASH card not visible.\nResources: ${JSON.stringify(resEntries)}\nSidePanel(All):\n${panelText}\nOriginal: ${err.message}`);
    }
    await dashCard.click();

    await sidePanel
      .getByRole("button", { name: "Download", exact: true })
      .and(sidePanel.locator("button:enabled"))
      .first()
      .click();
    const dashDownload = await waitForNewChromeDownload(seenDownloadIds);
    const dashProbe = ffprobeAndDecode(dashDownload.filename);
    assert.ok(dashProbe.formatName.includes("mp4"), `Expected mp4, got ${dashProbe.formatName}`);
    assert.ok(dashProbe.streams.some((s) => s.codecType === "video"), "DASH output must have video");
    assert.ok(dashProbe.streams.some((s) => s.codecType === "audio"), "DASH output must have audio");

    // 4. Unresolved MSE <video src="blob:..."> must show non-downloadable streaming notice
    //    and JSON analytics requests must not appear as video cards.
    await sidePanel.getByRole("button", { name: "Close details", exact: true }).click();
    assert.equal(
      await sidePanel.getByRole("button", { name: /analytics/i }).count(),
      0,
      "JSON analytics endpoint must not appear as a video card",
    );
    const mseCard = sidePanel.getByRole("button", { name: /video-\d+/i }).first();
    await mseCard.waitFor({ timeout: 10_000 });
    await mseCard.click();
    await sidePanel
      .locator("p", {
        hasText:
          "Streaming media detected. The original media source could not be identified.",
      })
      .first()
      .waitFor({ timeout: 10_000 });

    // Confirm production media-processing.worker was actually instantiated!
    const videoWorkerInstantiated = workerUrls.some((u) =>
      u.includes("media-processing.worker"),
    );
    assert.ok(
      videoWorkerInstantiated,
      `Expected production media-processing.worker instantiation, saw: ${JSON.stringify(workerUrls)}`,
    );
    assert.equal(
      consoleErrors.length,
      0,
      `Unexpected page errors: ${consoleErrors.join("; ")}`,
    );

    const evidence = {
      passed: true,
      browser: context.browser()?.version() ?? "chromium",
      workerUrls,
      videoWorkerInstantiated,
      hls: { variantCount: optionCount, probe: hlsProbe },
      dash: { probe: dashProbe },
      encryptedBlocked: true,
      unresolvedMseDetected: true,
      analyticsExcluded: true,
      consoleErrors,
    };
    writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
    console.log("PACKAGED CHROMIUM VIDEO E2E PASSED:", JSON.stringify(evidence, null, 2));
  } finally {
    await context.close();
    server.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
