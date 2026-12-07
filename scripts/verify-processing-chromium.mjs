import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { buildProfile } from "../config/build-profile.ts";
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
    ["validateMediaBytes", "media"],
    ["createAssetZip", "zip"],
    ["inspectModel", "model"],
    ["inspectTexture", "texture"],
    ["parseRasterDimensions", "dimensions"],
    ["inspectMediaStream", "stream-media"],
    ["saveArchiveToFile", "archive-export"],
    ["fetchObservedGlbRange", "glb-range"],
    ["fetchObservedGlbPrefix", "glb-range"],
    ["parseGlbPrefix", "glb-range"],
    ["sampleGlbRanges", "glb-range"],
  ];
  writeFileSync(entry, exports.map(([name, module]) =>
    `export { ${name} } from ${JSON.stringify(resolve(`lib/assets/${module}.ts`))};`).join("\n"));
  await build({
    configFile: false, publicDir: false, base: "./", worker: { format: "es" },
    resolve: { alias: { "#profile-shader": resolve(profile.shaderWorker) } },
    build: { outDir: resolve(temporary, "bench"), lib: { entry, formats: ["es"], fileName: "baseline" } },
  });
}
const fixtures = resolve(".output/processing-fixtures");
mkdirSync(fixtures, { recursive: true });
const media = new Map();
for (const size of [24, 31.5, 32.5, 50, 100, ...(phase2 ? [250, 500] : [])]) {
  const path = resolve(fixtures, `${size}-mib.mp4`);
  const ffmpeg = spawnSync("ffmpeg", [
    "-v", "error", "-y", "-f", "lavfi", "-i",
    "testsrc2=size=640x360:rate=30,noise=alls=100:allf=t+u:all_seed=1234",
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "12", "-pix_fmt", "yuv420p",
    "-threads", "2", "-fs", String(Math.floor(size * 1024 * 1024)), path,
  ], { stdio: "inherit" });
  assert.equal(ffmpeg.status, 0, "Generate playable deterministic H.264 fixtures with ffmpeg");
  media.set(`/${size}.mp4`, path);
}
const formats = ["mp3", "wav", "flac", "mov"];
for (const format of formats) {
  const path = resolve(fixtures, `sample.${format}`);
  const args = format === "mov"
    ? ["-i", resolve("scripts/fixtures/fixture.mp4"), "-c", "copy"]
    : ["-f", "lavfi", "-i", "sine=frequency=500:sample_rate=44100", "-t", "0.5"];
  const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args, path], { stdio: "inherit" });
  assert.equal(result.status, 0, `Generate ${format}`);
  media.set(`/sample.${format}`, path);
}
for (const format of ["mp4", "webm"]) {
  media.set(`/sample.${format}`, resolve(`scripts/fixtures/fixture.${format}`));
}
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
  const path = media.get(url.pathname);
  if (!path) {
    res.writeHead(404).end();
    return;
  }
  const ext = url.pathname.split(".").at(-1);
  const type = { mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", mov: "video/quicktime", webm: "video/webm" }[ext] ?? "video/mp4";
  const length = statSync(path).size;
  res.writeHead(200, {
    "Content-Type": type,
    ...(url.searchParams.has("unknown") ? {} : { "Content-Length": length }),
    "Access-Control-Allow-Origin": "*",
  });
  const source = createReadStream(path, url.searchParams.has("truncated") ? { end: length - 2 } : undefined);
  res.on("close", () => source.destroy());
  source.pipe(res);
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
  const results = await page.evaluate(async ({ url, workerName, baseline, phase2, phase3, phase4, websiteSample, prefixSample }) => {
    const worker = new Worker(`/assets/${workerName}`, { type: "module" });
    const job = (id, payload, transfer = []) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker timed out")), 20_000);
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
      const blob = await (await fetch(url)).blob();
      const video = document.createElement("video");
      const preview = URL.createObjectURL(blob);
      const playback = await new Promise((resolve, reject) => {
        video.onloadeddata = () => resolve({ duration: video.duration, width: video.videoWidth });
        video.onerror = reject;
        video.src = preview;
      }).finally(() => URL.revokeObjectURL(preview));
      const cold = performance.now();
      const validated = await job(1, { operation: "media.validate", format: "mp4", blob });
      const coldWorkerMs = performance.now() - cold;
      const warm = performance.now();
      const repeated = await job(2, { operation: "media.validate", format: "mp4", blob });
      const warmWorkerMs = performance.now() - warm;
      const details = await job(3, { operation: "media.inspect", blob });
      const png = new Blob([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=="), (char) => char.charCodeAt(0))], { type: "image/png" });
      const raster = await job(30, { operation: "media.inspect", blob: png });
      const hdr = new Blob(["#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n", new Uint8Array([32, 64, 128, 128])], { type: "image/vnd.radiance" });
      const texture = await job(31, { operation: "texture.inspect", format: "hdr", blob: hdr });
      const json = JSON.stringify({
        asset: { version: "2.0" },
        accessors: [{ type: "VEC3", componentType: 5126, count: 3 }],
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

      const shader = await job(33, { operation: "shader.inspect", language: "wgsl", stage: "unknown",
        source: "@compute @workgroup_size(8, 4) fn main() {}" });
      const mediaCoverage = {};
      for (const [index, format] of ["mp4", "webm", "mov", "mp3", "wav", "flac"].entries()) {
        const response = await fetch(new URL(`/sample.${format}`, url));
        const sample = await response.blob();
        mediaCoverage[format] = (await job(200 + index, { operation: "media.validate", format, blob: sample })).result;
      }
      const wave = await (await fetch(new URL("/sample.wav", url))).blob();
      const waveStream = wave.stream();
      const waveResult = await job(212, { operation: "media.stream", format: "wav", size: null, stream: waveStream }, [waveStream]);
      let mp3StreamResult;
      if (phase3) {
        const mp3 = bounded((await fetch(new URL("/sample.mp3?unknown", url))).body);
        mp3StreamResult = await job(213, { operation: "media.stream", format: "mp3", size: null, stream: mp3 }, [mp3]);
      }
      const mismatch = await job(210, { operation: "media.validate", format: "mp4", blob: wave });
      const overLimit = await job(211, { operation: "media.validate", format: "webm",
        blob: new Blob([new Uint8Array(32 * 1024 * 1024 + 1)]) });
      const archiveStarted = performance.now();
      let archiveBytes = 0;
      const archive = new WritableStream({ write(chunk) { archiveBytes += chunk.byteLength; } });
      const css = new Blob([".fixture { color: red; }\n".repeat(1024)], { type: "text/css" });
      const archiveResult = await job(4, { operation: "archive.write", output: archive, entries: [
        { name: "fixture.mp4", blob }, { name: "fixture.css", blob: css },
      ] }, [archive]);
      const archiveMs = performance.now() - archiveStarted;
      const zipChunks = [];
      const zipOutput = new WritableStream({ write(chunk) { zipChunks.push(chunk); } });
      const smallZip = await job(5, { operation: "archive.write", output: zipOutput, entries: [
        { name: "fixture.bin", blob: new Blob(["123456789"]) }, { name: "fixture.css", blob: css },
      ] }, [zipOutput]);
      const sampleZip = btoa(String.fromCharCode(...new Uint8Array(await new Blob(zipChunks).arrayBuffer())));
      const streams = [];
      for (const [index, size] of [31.5, 32.5, 50, 100, ...(phase2 ? [250, 500] : [])].entries()) {
        const response = await fetch(new URL(`/${size}.mp4`, url));
        const length = Number(response.headers.get("content-length"));
        const started = performance.now();
        const stream = bounded(response.body);
        const result = await job(10 + index, { operation: "media.stream", stream, format: "mp4", size: length }, [stream]);
        streams.push({ size, result, ms: performance.now() - started, length });
      }
      const response = await fetch(new URL("/50.mp4", url));
      const stream = bounded(response.body);
      const incorrectLength = await job(20, { operation: "media.stream", stream, format: "mp4", size: 50 }, [stream]);
      const unknown = bounded((await fetch(new URL("/50.mp4?unknown", url))).body);
      const unknownLength = await job(21, { operation: "media.stream", stream: unknown, format: "mp4", size: null }, [unknown]);
      const truncated = bounded((await fetch(new URL("/sample.mp4?unknown&truncated", url))).body);
      const incomplete = await job(22, { operation: "media.stream", stream: truncated, format: "mp4", size: null }, [truncated]);
      let cancelStarted;
      let sourceCancelled = false;
      const stalled = new ReadableStream({
        pull() {
          cancelStarted = performance.now();
          worker.postMessage({ kind: "cancel", id: 23, session: 1 });
        },
        cancel() { sourceCancelled = true; },
      }, { highWaterMark: 0 });
      const cancelled = await job(23, { operation: "media.stream", stream: stalled, format: "mp4", size: null }, [stalled]);
      const cancellationMs = performance.now() - cancelStarted;
      let destinations;
      if (phase2) {
        const toolkit = await import("/bench/baseline.js");
        // OPFS is used only by this extension test profile in place of the OS picker.
        const directory = await navigator.storage.getDirectory();
        const file = await directory.getFileHandle("media.mp4", { create: true });
        const response = await fetch(new URL("/50.mp4", url));
        const length = Number(response.headers.get("content-length"));
        const start = performance.now();
        const saved = await toolkit.inspectMediaStream(
          bounded(response.body), "mp4", length, new AbortController().signal, () => {}, file,
        );
        const mediaMs = performance.now() - start;
        const committed = await file.getFile();
        const hashBytes = await crypto.subtle.digest("SHA-256", await committed.arrayBuffer());
        const hash = Array.from(new Uint8Array(hashBytes), (value) => value.toString(16).padStart(2, "0")).join("");
        const bad = await fetch(new URL("/sample.mp4?unknown&truncated", url));
        const rejected = await toolkit.inspectMediaStream(
          bounded(bad.body), "mp4", null, new AbortController().signal, () => {}, file,
        );
        const unmodified = await file.getFile();
        const largerEntry = await (await fetch(new URL("/31.5.mp4", url))).blob();
        const archives = [];
        const archiveCss = new Blob([".sample { color: red; }\n".repeat(60_000)]);
        for (const target of [50, 100, 250, ...(phase3 ? [512] : []), ...(phase4 ? [1024] : [])]) {
          const name = `archive-${target}.zip`;
          const destination = await directory.getFileHandle(name, { create: true });
          async function* inputs() {
            yield { name: "large.mp4", blob: largerEntry };
            let remaining = target * 1024 * 1024 - largerEntry.size - (target >= 512 ? archiveCss.size : 0);
            let index = 0;
            while (remaining > 0) {
              const chunk = Math.min(remaining, blob.size);
              yield { name: `payload-${++index}.bin`, blob: blob.slice(0, chunk) };
              remaining -= chunk;
            }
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
        if (phase3) {
          async function* entries(second = "unknown") {
            for (const amount of [50, 100]) {
              const suffix = amount === 100 && second !== "mismatch" ? "?unknown" : "";
              const truncated = amount === 100 && second === "truncated" ? "&truncated" : "";
              const response = await fetch(new URL(`/${amount}.mp4${suffix}${truncated}`, url));
              const length = response.headers.get("content-length");
              const size = length === null ? null : Number(length) + (amount === 100 && second === "mismatch" ? 1 : 0);
              yield { kind: "media", format: "mp4", size, name: `validated-${amount}.mp4` };
              for await (const bytes of bounded(response.body)) yield { kind: "chunk", bytes };
              yield { kind: "end" };
            }
          }
          const name = "validated-streams.zip";
          const target = await directory.getFileHandle(name, { create: true });
          const started = performance.now();
          await toolkit.saveArchiveToFile(entries(), target, new AbortController().signal);
          const committedZip = await target.getFile();
          archives.push({ name, bytes: committedZip.size, ms: performance.now() - started });
          for (const fault of ["truncated", "mismatch"]) {
            let rejectedStream = false;
            try {
              await toolkit.saveArchiveToFile(entries(fault), target, new AbortController().signal);
            } catch {
              rejectedStream = (await target.getFile()).size === committedZip.size;
            }
            if (!rejectedStream) throw new Error(`ZIP did not roll back after a ${fault} streamed entry`);
          }
        }
        destinations = { archives, mediaMs, hash, saved, rejected, preserved: unmodified.size === committed.size };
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
        const originalMedia = await measure(async () => {
          original.validateMediaBytes(new Uint8Array(await blob.arrayBuffer()), "mp4");
        });
        const originalArchive = await measure(async () => original.createAssetZip([
          { name: "fixture.mp4", bytes: new Uint8Array(await blob.arrayBuffer()) },
          { name: "fixture.css", bytes: new Uint8Array(await css.arrayBuffer()) },
        ]).size);
        const queuedMedia = await measure(() => job(40, { operation: "media.validate", format: "mp4", blob }));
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
          for (let i = 0; i < 20; i++) await job(100 + i, { operation: "media.inspect", blob: png });
        });
        observer.disconnect();
        timings = { originalMedia, originalArchive, queuedMedia, originalModel, originalTexture, originalHeaders, workerHeaders };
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
      return { websiteModel, websitePrefix, wasmInitialBytes, destinations, mediaCoverage, waveResult, mp3StreamResult, mismatch, overLimit, boundedModel, largeModelMs, unknownLength, incomplete, cancelled, cancellationMs, sourceCancelled, raster, texture, model, modelMs, shader, timings, streams, incorrectLength, archiveResult, archiveMs, archiveBytes, smallZip, sampleZip, abi: wasm.abi_version(), bytes: blob.size, playback, validated, repeated, details, wasmInitMs, coldWorkerMs, warmWorkerMs };
    } finally {
      worker.terminate();
    }
  }, { url: `http://127.0.0.1:${server.address().port}/24.mp4`, workerName, baseline, phase2, phase3, phase4, websiteSample, prefixSample });
  clearInterval(timer);
  assert.equal(results.abi, 2);
  assert.equal(results.playback.width, 640);
  assert.ok(results.playback.duration > 0);
  assert.equal(results.validated.result, true);
  assert.equal(results.repeated.result, true);
  assert.equal(results.details.result?.videoCodec, "AVC");
  for (const { length, result } of results.streams) {
    assert.deepEqual(result.result, { scope: "container", status: "valid", bytes: length }, JSON.stringify(result));
  }
  assert.ok(results.streams[0].length < 32 * 1024 * 1024);
  assert.ok(results.streams[1].length > 32 * 1024 * 1024);
  assert.equal(results.incorrectLength.result.status, "incomplete");
  assert.ok(Object.values(results.mediaCoverage).every((valid) => valid === true), JSON.stringify(results.mediaCoverage));
  assert.equal(results.mismatch.kind, "error");
  assert.equal(results.mismatch.code, "invalid");
  assert.equal(results.waveResult.result.status, "valid");
  assert.equal(results.overLimit.code, "limit");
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
  assert.equal(results.shader.kind, "error", "Quick Worker must reject the Full-only shader job");
  assert.equal(results.archiveResult.result, true);
  assert.equal(results.smallZip.result, true);
  assert.ok(results.archiveBytes < results.bytes + 1024);
  const zipPath = resolve(fixtures, "streamed.zip");
  writeFileSync(zipPath, Buffer.from(results.sampleZip, "base64"));
  const archiveCheck = spawnSync("unzip", ["-t", zipPath], { encoding: "utf8" });
  assert.equal(archiveCheck.status, 0, archiveCheck.stdout + archiveCheck.stderr);
  if (phase3) {
    assert.equal(results.mp3StreamResult.result.status, "valid");
    assert.equal(results.websiteModel.result.details.validationCoverage, "metadata_only");
    assert.equal(results.websiteModel.result.details.declaredBufferBytes, 100 * 1024 * 1024);
    assert.equal(results.websitePrefix.result.details.validationCoverage, "prefix_only");
    assert.equal(results.websitePrefix.result.details.packageReady, false);
    assert.equal(results.websitePrefix.result.details.declaredBufferBytes, 100 * 1024 * 1024);
  }
  if (phase2) {
    const expectedHash = createHash("sha256");
    for await (const chunk of createReadStream(media.get("/50.mp4"))) expectedHash.update(chunk);
    assert.equal(results.destinations.hash, expectedHash.digest("hex"));
    assert.equal(results.destinations.saved.status, "valid");
    assert.equal(results.destinations.rejected.status, "incomplete");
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
      if (archive.name === "validated-streams.zip") {
        for (const size of [50, 100]) {
          const extracted = spawnSync("unzip", ["-p", await download.path(), `validated-${size}.mp4`],
            { maxBuffer: 110 * 1024 * 1024 });
          assert.equal(extracted.status, 0);
          const reference = createHash("sha256");
          for await (const part of createReadStream(media.get(`/${size}.mp4`))) reference.update(part);
          assert.equal(createHash("sha256").update(extracted.stdout).digest("hex"), reference.digest("hex"));
        }
      }
      await page.evaluate(async (name) => (await navigator.storage.getDirectory()).removeEntry(name), archive.name);
    }
  }
  const { sampleZip: _sampleZip, ...evidence } = results;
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
