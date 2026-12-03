import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createReadStream, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const extension = resolve(".output/chrome-mv3");
const fixtures = resolve(".output/processing-fixtures");
mkdirSync(fixtures, { recursive: true });
const media = new Map();
for (const size of [24, 31.5, 32.5, 50, 100]) {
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
const server = createServer((req, res) => {
  const path = media.get(req.url);
  if (!path) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": "video/mp4",
    "Content-Length": statSync(path).size,
    "Access-Control-Allow-Origin": "*",
  });
  createReadStream(path).pipe(res);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const workerName = readdirSync(resolve(extension, "assets")).find((name) => /^asset\.worker-.*\.js$/.test(name));
assert.ok(workerName);
let context;
try {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const service = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const origin = `chrome-extension://${new URL(service.url()).host}`;
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(`${origin}/popup.html`);
  const results = await page.evaluate(async ({ url, workerName }) => {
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
      await wasm.default();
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
      for (const [index, size] of [31.5, 32.5, 50, 100].entries()) {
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
      return { streams, incorrectLength, archiveResult, archiveMs, archiveBytes, smallZip, sampleZip, abi: wasm.abi_version(), bytes: blob.size, playback, validated, repeated, details, wasmInitMs, coldWorkerMs, warmWorkerMs };
    } finally {
      worker.terminate();
    }
  }, { url: `http://127.0.0.1:${server.address().port}/24.mp4`, workerName });
  assert.equal(results.abi, 1);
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
  assert.equal(results.archiveResult.result, true);
  assert.equal(results.smallZip.result, true);
  assert.ok(results.archiveBytes < results.bytes + 1024);
  const zipPath = resolve(fixtures, "streamed.zip");
  writeFileSync(zipPath, Buffer.from(results.sampleZip, "base64"));
  const archiveCheck = spawnSync("unzip", ["-t", zipPath], { encoding: "utf8" });
  assert.equal(archiveCheck.status, 0, archiveCheck.stdout + archiveCheck.stderr);
  const { sampleZip: _sampleZip, ...evidence } = results;
  writeFileSync(".output/processing-chromium.json", JSON.stringify(evidence, null, 2));
  console.log(evidence);
} finally {
  await context?.close();
  server.close();
}
