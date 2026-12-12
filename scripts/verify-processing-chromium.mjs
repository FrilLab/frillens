import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { buildProfile } from "../config/build-profile.ts";
import { localDecoders } from "../config/local-decoders.ts";
import { createFixtureAssets, makeLargeFixtureGlb } from "./fixtures/assets.mjs";

const profile = buildProfile();
const packaged = resolve(profile.outDir, "chrome-mv3");
const baseline = process.argv.includes("--benchmark");
const phase4 = process.argv.includes("--phase4");
const phase3 = phase4 || process.argv.includes("--phase3");
const phase2 = phase3 || process.argv.includes("--phase2");
const temporary = baseline || phase2 ? mkdtempSync(resolve(tmpdir(), "frillens-processing-")) : null;
const extension = temporary ?? packaged;
if (temporary) {
  cpSync(packaged, temporary, { recursive: true });
  const local = createRequire(import.meta.url);
  const { build } = await import(pathToFileURL(createRequire(local.resolve("wxt")).resolve("vite")).href);
  const entry = resolve(".output/processing-baseline.ts");
  const exports = [
    ["createAssetZip", "zip"],
    ["inspectModel", "model"],
    ["inspectTexture", "texture"],
    ["parseRasterDimensions", "dimensions"],
    ["saveArchiveToFile", "archive-export"],
    ["fetchObservedGlbRange", "glb-range"],
    ["fetchObservedGlbPrefix", "glb-range"],
    ["parseGlbPrefix", "glb-range"],
    ["sampleGlbRanges", "glb-range"],
  ];
  writeFileSync(entry, exports.map(([name, module]) =>
    `export { ${name} } from ${JSON.stringify(resolve(`lib/assets/${module}.ts`))};`).join("\n"));
  await build({
    configFile: false, publicDir: false, base: "./", worker: { format: "es", plugins: () => [localDecoders()] },
    build: { outDir: resolve(temporary, "bench"), lib: { entry, formats: ["es"], fileName: "baseline" } },
  });
}
const fixtures = resolve(".output/processing-fixtures");
mkdirSync(fixtures, { recursive: true });
const largeGlb = phase3 ? makeLargeFixtureGlb(createFixtureAssets().models["fixture.glb"][1], 100 * 1024 * 1024) : null;
let glbRangeBytes = 0;
let glbPrefixResponseBytes = 0;
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (largeGlb && url.pathname === "/glb-demo.html") {
    res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>Large model fixture</title>");
    return;
  }
  if (largeGlb && url.pathname === "/website.glb") {
    const etag = '"frillens-glb-fixture"';
    if (url.searchParams.has("prefix")) {
      if (req.headers.range) {
        res.writeHead(200, { "Content-Type": "model/gltf-binary" }).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "model/gltf-binary", "Content-Length": largeGlb.length });
      const chunkSize = 64 * 1024;
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= largeGlb.length) {
          clearInterval(timer);
          res.end();
          return;
        }
        const bytes = largeGlb.subarray(offset, offset + chunkSize);
        res.write(bytes);
        offset += bytes.length;
        glbPrefixResponseBytes += bytes.length;
      }, 15);
      res.on("close", () => clearInterval(timer));
      return;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (range) {
      if (req.headers["if-match"] && req.headers["if-match"] !== etag) {
        res.writeHead(412).end();
        return;
      }
      const start = Number(range[1]);
      const end = Number(range[2]);
      const body = largeGlb.subarray(start, end + 1);
      glbRangeBytes += body.length;
      res.writeHead(206, { "Content-Type": "model/gltf-binary", ETag: etag, "Content-Range": `bytes ${start}-${end}/${largeGlb.length}`, "Content-Length": body.length }).end(body);
      return;
    }
    res.writeHead(200, { "Content-Type": "model/gltf-binary", ETag: etag, "Content-Length": largeGlb.length }).end(largeGlb);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const workerName = readdirSync(resolve(extension, "assets")).find((name) => /^asset\.worker-.*\.js$/.test(name));
assert.ok(workerName);
let context;
try {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    acceptDownloads: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const service = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const origin = `chrome-extension://${new URL(service.url()).host}`;
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(`${origin}/sidepanel.html`);
  await page.getByRole("heading", { name: "FrilLens" }).waitFor();
  assert.equal(await page.getByRole("switch").getAttribute("aria-checked"), "false");
  await page.goto(`${origin}/popup.html`);
  await page.getByRole("heading", { name: "FrilLens" }).waitFor();
  assert.equal(await page.getByRole("switch").getAttribute("aria-checked"), "false");
  let websiteSample;
  let prefixSample;
  if (phase3) {
    const host = `http://127.0.0.1:${server.address().port}`;
    const browserPage = await context.newPage();
    await browserPage.goto(`${host}/glb-demo.html`);
    const source = await page.evaluate(async () => (await import("/bench/baseline.js")).fetchObservedGlbRange.toString());
    const handle = await browserPage.evaluateHandle(`(${source})`);
    // The hosted browser makes the actual credentialless range requests. Exercise the Worker
    // against the samples from that page without changing the packaged manifest's permissions.
    const reply = (start, length, tag) => browserPage.evaluate(
      ({ read, url, origin, offset, count, etag }) => read(url, origin, offset, count, etag),
      { read: handle, url: `${host}/website.glb`, origin: host, offset: start, count: length, etag: tag },
    );
    const initial = await reply(0, 12, null);
    assert.ok(initial, "Expected authorized same-origin GLB range");
    const first = await reply(12, 8, initial.tag);
    const jsonSize = Buffer.from(first.body, "base64").readUInt32LE(0);
    const bin = await reply(20 + jsonSize, 8, initial.tag);
    const json = await reply(20, jsonSize, initial.tag);
    assert.equal(await reply(0, 12, '"invalid-fixture-tag"'), null);
    websiteSample = { size: initial.total, prefix: initial.body, headers: [first.body, bin.body], json: json.body };
    assert.ok(first && bin && json && glbRangeBytes < 8192 && initial.total > 100 * 1024 * 1024);
    const prefixSource = await page.evaluate(async () => (await import("/bench/baseline.js")).fetchObservedGlbPrefix.toString());
    const prefixHandle = await browserPage.evaluateHandle(`(${prefixSource})`);
    const prefixUrl = `${host}/website.glb?prefix`;
    prefixSample = await browserPage.evaluate(
      ({ fetchPrefix, url, origin }) => fetchPrefix(url, origin, 256 * 1024 * 1024, 2 * 1024 * 1024),
      { fetchPrefix: prefixHandle, url: prefixUrl, origin: host },
    );
    assert.ok(prefixSample, "Server without ranges should return a bounded GLB prefix");
    assert.ok(glbPrefixResponseBytes < 1024 * 1024, "The response was cancelled before downloading BIN");
    await browserPage.close();
  }
  const perf = await context.newCDPSession(page);
  await perf.send("Performance.enable");
  const heap = async () => (await perf.send("Performance.getMetrics")).metrics.find((metric) => metric.name === "JSHeapUsedSize")?.value;
  const heapBefore = await heap();
  const archiveHeapSamples = [];
  const archiveRssSamples = [];
  let measureArchive = false;
  await page.exposeFunction("measureLargeArchive", (active) => { measureArchive = active; });
  const timer = setInterval(async () => {
    if (!measureArchive) return;
    const sample = await heap().catch(() => undefined);
    if (sample !== undefined) archiveHeapSamples.push(sample);
    const ps = spawnSync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8" });
    if (ps.status === 0) {
      const rows = ps.stdout.trim().split("\n").map((row) => row.trim().split(/\s+/).map(Number));
      const descendants = new Set([process.pid]);
      let previous = 0;
      while (descendants.size !== previous) {
        previous = descendants.size;
        for (const [pid, parent] of rows) if (descendants.has(parent)) descendants.add(pid);
      }
      archiveRssSamples.push(1024 * rows.reduce((total, [pid, _parent, rss]) =>
        pid !== process.pid && descendants.has(pid) ? total + rss : total, 0));
    }
  }, 100);
  timer.unref();
  const results = await page.evaluate(async ({ workerName, baseline, phase2, phase3, phase4, websiteSample, prefixSample }) => {
    const worker = new Worker(`/assets/${workerName}`, { type: "module" });
    const job = (id, payload, transfer = []) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker timed out")), 120_000);
      worker.onmessage = ({ data }) => {
        if (data.id !== id || data.kind === "progress") return;
        clearTimeout(timeout);
        resolve(data);
      };
      worker.onerror = (event) => { clearTimeout(timeout); reject(new Error(event.message)); };
      worker.postMessage({ kind: "run", id, session: 1, job: payload }, transfer);
    });
    function bounded(body) {
      const reader = body.getReader({ mode: "byob" });
      return new ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read(new Uint8Array(1024 * 1024));
          if (value?.length) controller.enqueue(value);
          if (done) controller.close();
        },
        cancel: () => reader.cancel(),
      }, { highWaterMark: 0 });
    }
    try {
      const started = performance.now();
      const wasm = await import("/wasm/frillens.js");
      const wasmRuntime = await wasm.default();
      const wasmInitialBytes = wasmRuntime.memory.buffer.byteLength;
      const wasmInitMs = performance.now() - started;
      const retiredBindings = ["IsoValidation", "WaveValidation", "Mp3Validation"].filter((name) => name in wasm);
      const png = new Blob([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=="), (char) => char.charCodeAt(0))], { type: "image/png" });
      const raster = await job(30, { operation: "raster.inspect", blob: png });
      // Valid private ancillary PNG chunk: bounded reusable payload, correct CRC.
      const ancillary = new Uint8Array(1024 * 1024);
      const view = new DataView(ancillary.buffer);
      view.setUint32(0, ancillary.length - 12);
      ancillary.set([102, 114, 73, 76], 4); // frIL
      let crc = 0xffffffff;
      for (const byte of ancillary.subarray(4, ancillary.length - 4)) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
      }
      view.setUint32(ancillary.length - 4, (crc ^ 0xffffffff) >>> 0);
      const ancillaryBlob = new Blob([ancillary]);
      const largePng = (mib) => new Blob([png.slice(0, png.size - 12), ...Array(mib).fill(ancillaryBlob), png.slice(png.size - 12)], { type: "image/png" });
      const blob = largePng(24);
      const diskCanvas = new OffscreenCanvas(2048, 1024);
      diskCanvas.getContext("2d").fillRect(0, 0, 2048, 1024);
      const diskPng = await diskCanvas.convertToBlob({ type: "image/png" });
      const diskSource = new Blob([diskPng.slice(0, diskPng.size - 12), ...Array(24).fill(ancillaryBlob), diskPng.slice(diskPng.size - 12)], { type: "image/png" });
      const diskStream = bounded(diskSource.stream());
      const diskPreview = await job(244, { operation: "raster.disk-preview", stream: diskStream, format: "png", size: diskSource.size, edge: 1024 }, [diskStream]);
      const diskTruncated = bounded(diskSource.slice(0, diskSource.size - 1).stream());
      const diskInvalid = await job(245, { operation: "raster.disk-preview", stream: diskTruncated, format: "png", size: null, edge: 180 }, [diskTruncated]);
      const diskDirectory = await (await navigator.storage.getDirectory()).getDirectoryHandle("frillens-glb-staging-v1");
      let diskStagingEntries = 0;
      for await (const _entry of diskDirectory.values()) diskStagingEntries++;
      const diskResult = diskPreview.kind === "result" ? { ...diskPreview, result: { ...diskPreview.result, blob: undefined, previewBytes: diskPreview.result.blob.size } } : diskPreview;
      const retiredValidate = await job(1, { operation: "media.validate", format: "mp4", blob: png });
      const retiredStreamInput = bounded(png.stream());
      const retiredStream = await job(2, { operation: "media.stream", format: "mp4", size: png.size, stream: retiredStreamInput }, [retiredStreamInput]);
      const retiredDetails = await job(3, { operation: "media.inspect", blob: png });
      const hdr = new Blob(["#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n", new Uint8Array([32, 64, 128, 128])], { type: "image/vnd.radiance" });
      const texture = await job(31, { operation: "texture.inspect", format: "hdr", blob: hdr });
      const json = JSON.stringify({
        asset: { version: "2.0" },
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
        accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        buffers: [{ byteLength: 12 * 1024 * 1024 }],
      });
      const padded = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4));
      const bin = new Uint8Array(12 * 1024 * 1024);
      const prefix = new Uint8Array(20);
      const header = new DataView(prefix.buffer);
      header.setUint32(0, 0x46546c67, true);
      header.setUint32(4, 2, true);
      header.setUint32(8, prefix.length + padded.length + 8 + bin.length, true);
      header.setUint32(12, padded.length, true);
      header.setUint32(16, 0x4e4f534a, true);
      const binHeader = new Uint8Array(8);
      new DataView(binHeader.buffer).setUint32(0, bin.length, true);
      binHeader.set([66, 73, 78, 0], 4);
      const glb = new Blob([prefix, padded, binHeader, bin], { type: "model/gltf-binary" });
      const modelStart = performance.now();
      const model = await job(32, { operation: "model.inspect", format: "glb", blob: glb });
      const modelMs = performance.now() - modelStart;
      const largeBinBytes = 96 * 1024 * 1024;
      const largeJson = json.replace(String(bin.length), String(largeBinBytes));
      const largePadded = new TextEncoder().encode(largeJson.padEnd(Math.ceil(largeJson.length / 4) * 4));
      const largeFileBytes = prefix.length + largePadded.length + 8 + largeBinBytes;
      const largeHeader = prefix.slice();
      new DataView(largeHeader.buffer).setUint32(8, largeFileBytes, true);
      new DataView(largeHeader.buffer).setUint32(12, largePadded.length, true);
      const largeBinHeader = binHeader.slice();
      new DataView(largeBinHeader.buffer).setUint32(0, largeBinBytes, true);
      const largeModel = new Blob([largeHeader, largePadded, largeBinHeader, ...Array(8).fill(new Blob([bin]))], { type: "model/gltf-binary" });
      const largeModelStart = performance.now();
      const boundedModel = await job(34, { operation: "model.metadata", blob: largeModel });
      const largeModelMs = performance.now() - largeModelStart;
      const fileStream = (file) => {
        let offset = 0;
        return new ReadableStream({
          async pull(controller) {
            if (offset === file.size) { controller.close(); return; }
            const end = Math.min(file.size, offset + 1024 * 1024);
            controller.enqueue(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
            offset = end;
          },
        });
      };
      let streamedModel = null;
      let truncatedModel = null;
      let stagingEntries = null;
      if (phase3) {
        const stream = fileStream(largeModel);
        streamedModel = await job(242, { operation: "model.stream", stream, size: largeModel.size, preview: false }, [stream]);
        const truncated = fileStream(largeModel.slice(0, 2 * 1024 * 1024));
        truncatedModel = await job(243, { operation: "model.stream", stream: truncated, size: null, preview: false }, [truncated]);
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle("frillens-glb-staging-v1");
        stagingEntries = 0;
        for await (const _entry of directory.values()) stagingEntries++;
      }

      const shader = await job(33, { operation: "shader.inspect", language: "wgsl", stage: "unknown",
        source: "@compute @workgroup_size(8, 4) fn main() {}" });
      const archiveStarted = performance.now();
      let archiveBytes = 0;
      const archive = new WritableStream({ write(chunk) { archiveBytes += chunk.byteLength; } });
      const css = new Blob([".fixture { color: red; }\n".repeat(1024)], { type: "text/css" });
      const archiveResult = await job(4, { operation: "archive.write", output: archive, entries: [
        { name: "fixture.png", blob }, { name: "fixture.css", blob: css },
      ] }, [archive]);
      const archiveMs = performance.now() - archiveStarted;
      const zipChunks = [];
      const zipOutput = new WritableStream({ write(chunk) { zipChunks.push(chunk); } });
      const smallZip = await job(5, { operation: "archive.write", output: zipOutput, entries: [
        { name: "fixture.bin", blob: new Blob(["123456789"]) }, { name: "fixture.css", blob: css },
      ] }, [zipOutput]);
      const sampleZip = btoa(String.fromCharCode(...new Uint8Array(await new Blob(zipChunks).arrayBuffer())));
      const streams = [];
      for (const [index, size] of [8, 32, 50, 100, ...(phase2 ? [250, 500] : [])].entries()) {
        const sample = largePng(size);
        const length = sample.size;
        const started = performance.now();
        const stream = bounded(sample.stream());
        const result = await job(10 + index, { operation: "raster.stream", stream, format: "png", size: length }, [stream]);
        streams.push({ size, result, ms: performance.now() - started, length });
      }
      const stream = bounded(blob.stream());
      const incorrectLength = await job(20, { operation: "raster.stream", stream, format: "png", size: blob.size + 1 }, [stream]);
      const unknown = bounded(blob.stream());
      const unknownLength = await job(21, { operation: "raster.stream", stream: unknown, format: "png", size: null }, [unknown]);
      const truncated = bounded(png.slice(0, png.size - 1).stream());
      const incomplete = await job(22, { operation: "raster.stream", stream: truncated, format: "png", size: null }, [truncated]);
      let cancelStarted;
      let sourceCancelled = false;
      const stalled = new ReadableStream({
        pull() {
          cancelStarted = performance.now();
          worker.postMessage({ kind: "cancel", id: 23, session: 1 });
        },
        cancel() { sourceCancelled = true; },
      }, { highWaterMark: 0 });
      const cancelled = await job(23, { operation: "raster.stream", stream: stalled, format: "png", size: null }, [stalled]);
      const cancellationMs = performance.now() - cancelStarted;
      let destinations;
      if (phase2) {
        const toolkit = await import("/bench/baseline.js");
        // OPFS is used only by this extension test profile in place of the OS picker.
        const directory = await navigator.storage.getDirectory();
        const archives = [];
        const archiveCss = new Blob([".sample { color: red; }\n".repeat(60_000)]);
        for (const target of [50, 100, 250, ...(phase3 ? [512] : []), ...(phase4 ? [1024] : [])]) {
          const name = `archive-${target}.zip`;
          const destination = await directory.getFileHandle(name, { create: true });
          async function* inputs() {
            let remaining = target * 1024 * 1024 - archiveCss.size;
            let index = 0;
            while (remaining >= blob.size) {
              yield { name: `asset-${++index}.png`, blob };
              remaining -= blob.size;
            }
            if (remaining > 0) yield { name: "padding.bin", blob: blob.slice(0, remaining) };
            yield { name: "text.css", blob: archiveCss };
          }
          const started = performance.now();
          if (target === 1024) await window.measureLargeArchive(true);
          try {
            await toolkit.saveArchiveToFile(inputs(), destination, new AbortController().signal);
          } finally {
            if (target === 1024) await window.measureLargeArchive(false);
          }
          archives.push({ name, bytes: (await destination.getFile()).size, ms: performance.now() - started });
        }
        // A legacy streamed-media part must fail without overwriting an existing ZIP.
        const rollback = await directory.getFileHandle("rollback.zip", { create: true });
        async function* validEntries() { yield { name: "fixture.png", blob: png }; }
        await toolkit.saveArchiveToFile(validEntries(), rollback, new AbortController().signal);
        const original = await (await rollback.getFile()).arrayBuffer();
        let preserved = false;
        async function* invalidEntries() {
          yield { name: "fixture.png", blob: png };
          yield { kind: "media", name: "legacy.mp4", size: 1, format: "mp4" };
        }
        try {
          await toolkit.saveArchiveToFile(invalidEntries(), rollback, new AbortController().signal);
        } catch {
          const after = new Uint8Array(await (await rollback.getFile()).arrayBuffer());
          const before = new Uint8Array(original);
          preserved = after.length === before.length && after.every((byte, index) => byte === before[index]);
        }
        await directory.removeEntry("rollback.zip");
        destinations = { archives, preserved };
      }
      let timings;
      if (baseline) {
        const original = await import("/bench/baseline.js");
        const longTasks = [];
        const observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries()));
        observer.observe({ type: "longtask" });
        async function measure(run) {
          const start = performance.now();
          const value = await run();
          const end = performance.now();
          await new Promise((resolve) => setTimeout(resolve, 20));
          const tasks = longTasks.filter((task) => task.startTime > start - 2 && task.startTime < end);
          return { ms: end - start, longTasks: tasks.map((task) => task.duration), ...(value ? { value } : {}) };
        }
        const originalArchive = await measure(async () => original.createAssetZip([
          { name: "fixture.png", bytes: new Uint8Array(await blob.arrayBuffer()) },
          { name: "fixture.css", bytes: new Uint8Array(await css.arrayBuffer()) },
        ]).size);
        const originalModel = await measure(async () => {
          original.inspectModel(new Uint8Array(await glb.arrayBuffer()), "glb");
        });
        const originalTexture = await measure(async () => {
          original.inspectTexture(new Uint8Array(await hdr.arrayBuffer()), "hdr");
        });
        const originalHeaders = await measure(async () => {
          const bytes = new Uint8Array(await png.arrayBuffer());
          for (let i = 0; i < 20; i++) original.parseRasterDimensions(bytes, "png");
        });
        const workerHeaders = await measure(async () => {
          for (let i = 0; i < 20; i++) await job(100 + i, { operation: "raster.inspect", blob: png });
        });
        observer.disconnect();
        timings = { originalArchive, originalModel, originalTexture, originalHeaders, workerHeaders };
      }
      const fromBase64 = (encoded) => Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
      const websiteModel = websiteSample && await job(240, {
        operation: "model.metadata.ranges",
        sample: {
          size: websiteSample.size,
          prefix: fromBase64(websiteSample.prefix),
          headers: websiteSample.headers.map(fromBase64),
          json: fromBase64(websiteSample.json),
        },
      });
      const websitePrefix = prefixSample && await job(241, {
        operation: "model.metadata.ranges",
        sample: (await import("/bench/baseline.js")).parseGlbPrefix(prefixSample),
      });
      return { diskResult, diskInvalid, diskStagingEntries, streamedModel, truncatedModel, stagingEntries, websiteModel, websitePrefix, wasmInitialBytes, destinations, retiredBindings, retiredValidate, retiredStream, retiredDetails, boundedModel, largeModelMs, unknownLength, incomplete, cancelled, cancellationMs, sourceCancelled, raster, texture, model, modelMs, shader, timings, streams, incorrectLength, archiveResult, archiveMs, archiveBytes, smallZip, sampleZip, abi: wasm.abi_version(), bytes: blob.size, wasmInitMs };
    } finally {
      worker.terminate();
    }
  }, { workerName, baseline, phase2, phase3, phase4, websiteSample, prefixSample });
  clearInterval(timer);
  assert.equal(results.abi, 2);
  assert.equal(results.diskResult.kind, "result", JSON.stringify(results.diskResult));
  assert.ok(results.diskResult.result.sourceBytes > 16 * 1024 * 1024);
  assert.equal(results.diskResult.result.sourceWidth, 2048);
  assert.equal(results.diskResult.result.sourceHeight, 1024);
  assert.equal(results.diskResult.result.previewWidth, 1024);
  assert.equal(results.diskResult.result.previewHeight, 512);
  assert.ok(results.diskResult.result.previewBytes > 0 && results.diskResult.result.previewBytes < 5 * 1024 * 1024);
  assert.equal(results.diskInvalid.kind, "error");
  assert.equal(results.diskStagingEntries, 0);
  assert.deepEqual(results.retiredBindings, []);
  for (const result of [results.retiredValidate, results.retiredStream, results.retiredDetails]) {
    assert.equal(result.kind, "error", "Retired Worker commands must fail");
  }
  for (const { length, result } of results.streams) {
    assert.equal(result.result.status, "valid", JSON.stringify(result));
    assert.equal(result.result.bytes, length);
    assert.equal(result.result.width, 1);
    assert.equal(result.result.height, 1);
  }
  assert.ok(results.streams[0].length < 32 * 1024 * 1024);
  assert.ok(results.streams[1].length > 32 * 1024 * 1024);
  assert.equal(results.incorrectLength.result.status, "incomplete");
  assert.equal(results.unknownLength.result.status, "valid");
  assert.equal(results.incomplete.result.status, "incomplete");
  assert.equal(results.cancelled.kind, "cancelled");
  assert.equal(results.sourceCancelled, true);
  assert.equal(results.raster.result.bitDepth, 8);
  assert.equal(results.raster.result.alpha, true);
  assert.equal(results.texture.result.decodedBytes, 12);
  assert.equal(results.model.result.details.geometry.triangles, 1);
  assert.equal(results.boundedModel.result.details.geometry.triangles, 1);
  assert.equal(results.boundedModel.result.details.validationCoverage, "metadata_only");
  assert.equal(results.boundedModel.result.details.packageReady, false);
  if (phase3) {
    assert.equal(results.streamedModel.kind, "result");
    assert.equal(results.streamedModel.result.details.validationCoverage, "structural");
    assert.equal(results.streamedModel.result.details.geometryPayload, "checked");
    assert.equal(results.streamedModel.result.details.geometry.triangles, 1);
    assert.ok(results.streamedModel.result.sourceBytes > 96 * 1024 * 1024);
    assert.equal(results.truncatedModel.kind, "error");
    assert.equal(results.stagingEntries, 0);
  }
  assert.equal(results.shader.kind, "error", "Quick Worker must reject the Full-only shader job");
  assert.equal(results.archiveResult.result, true);
  assert.equal(results.smallZip.result, true);
  assert.ok(results.archiveBytes < results.bytes + 1024);
  const zipPath = resolve(fixtures, "streamed.zip");
  writeFileSync(zipPath, Buffer.from(results.sampleZip, "base64"));
  const archiveCheck = spawnSync("unzip", ["-t", zipPath], { encoding: "utf8" });
  assert.equal(archiveCheck.status, 0, archiveCheck.stdout + archiveCheck.stderr);
  if (phase3) {
    assert.equal(results.websiteModel.result.details.validationCoverage, "metadata_only");
    assert.equal(results.websiteModel.result.details.declaredBufferBytes, 100 * 1024 * 1024);
    assert.equal(results.websitePrefix.result.details.validationCoverage, "prefix_only");
    assert.equal(results.websitePrefix.result.details.packageReady, false);
    assert.equal(results.websitePrefix.result.details.declaredBufferBytes, 100 * 1024 * 1024);
  }
  if (phase2) {
    assert.equal(results.destinations.preserved, true);
    for (const archive of results.destinations.archives) {
      const downloaded = page.waitForEvent("download");
      await page.evaluate(async (name) => {
        const directory = await navigator.storage.getDirectory();
        const file = await (await directory.getFileHandle(name)).getFile();
        const link = document.createElement("a");
        link.href = URL.createObjectURL(file);
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
      }, archive.name);
      const download = await downloaded;
      const tested = spawnSync("unzip", ["-t", await download.path()], { encoding: "utf8" });
      assert.equal(tested.status, 0, tested.stdout + tested.stderr);
      await page.evaluate(async (name) => (await navigator.storage.getDirectory()).removeEntry(name), archive.name);
    }
  }
  const { sampleZip: _sampleZip, ...evidence } = results;
  evidence.browserVersion = context.browser()?.version() ?? await page.evaluate(() => navigator.userAgent);
  evidence.offscreenCanvas = await page.evaluate(async () => {
    if (typeof OffscreenCanvas !== "function") return { available: false };
    const canvas = new OffscreenCanvas(192, 112);
    const ctx = canvas.getContext("2d");
    if (!ctx) return { available: false };
    const started = performance.now();
    ctx.fillStyle = "#1186ce";
    ctx.fillRect(0, 0, 192, 112);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    const ms = performance.now() - started;
    const image = await createImageBitmap(blob);
    try { return { available: true, ms, bytes: blob.size, width: image.width, height: image.height }; }
    finally { image.close(); canvas.width = 0; canvas.height = 0; }
  });
  evidence.memory = { mainPageHeapBefore: heapBefore, mainPageHeapAfter: await heap(), wasmMainInitialBytes: results.wasmInitialBytes };
  if (phase4) {
    assert.ok(archiveHeapSamples.length > 0, "Sample JS heap while the 1 GiB file is written");
    evidence.memory.archive1024MiB = {
      mainPageHeapSamples: archiveHeapSamples,
      browserChildRssSamples: archiveRssSamples,
    };
  }
  if (phase3) {
    evidence.websiteGlbRangeBytes = glbRangeBytes;
    evidence.websiteGlbPrefixResponseBytes = glbPrefixResponseBytes;
  }
  writeFileSync(".output/processing-chromium.json", JSON.stringify(evidence, null, 2));
  console.log(evidence);
} finally {
  await context?.close();
  server.close();
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
