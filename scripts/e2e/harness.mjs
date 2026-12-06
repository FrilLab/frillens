import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

export function sha256Bytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Some Chromium versions report the Blob URL basename when Playwright owns
// the final path. Inspect the actual Chrome API request and the resulting bytes.
export async function assertDownloadName(view, download, name) {
  if (download.suggestedFilename() === name) return;
  const requested = await view.evaluate(() => window.__frillensDownloadNames.at(-1));
  assert.equal(requested, name);
}

// Exercise actual mesh visibility rather than only the control's label.
export async function verifyMeshVisibility(view) {
  const summary = view.locator("summary").filter({ hasText: "Scene meshes" });
  await summary.getByText("2/2 visible", { exact: true }).waitFor();
  const list = view.getByRole("list", { name: "Meshes", exact: true });
  assert.equal(await list.isVisible(), false);
  await summary.click();
  const toggles = list.getByRole("button", { name: /^Mesh \d+ visibility:/ });
  assert.equal(await toggles.count(), 2);
  const first = toggles.nth(0);
  const second = toggles.nth(1);
  assert.equal(await first.getAttribute("aria-pressed"), "true");
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  await first.click();
  await summary.getByText("1/2 visible", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  await list.getByRole("button", { name: /^Select mesh 2:/ }).click();
  assert.equal(
    await second.getAttribute("aria-pressed"),
    "true",
    "Selecting materials does not toggle visibility",
  );
  await summary.click();
  assert.equal(await list.isVisible(), false);
  await summary.getByText("1/2 visible", { exact: true }).waitFor();
  await summary.click();
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  const showAll = view.getByRole("button", { name: "Show all", exact: true });
  const hideAll = view.getByRole("button", { name: "Hide all", exact: true });
  await hideAll.click();
  await summary.getByText("0/2 visible", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("aria-pressed"), "false");
  assert.equal(await second.getAttribute("aria-pressed"), "false");
  assert.equal(await hideAll.isDisabled(), true);

  const canvas = view.getByRole("region", { name: "3D view", exact: true }).locator("canvas");
  async function countPixels() {
    await canvas.scrollIntoViewIfNeeded();
    // Allow the existing IntersectionObserver to resume the render lane.
    await canvas.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    return view.getByRole("button", { name: "Fit view", exact: true }).evaluate(
      (node) =>
        new Promise((resolve) => {
          node.click();
          requestAnimationFrame(() => {
            const c = node.closest(".space-y-2").querySelector("canvas");
            const gl = c.getContext("webgl2");
            const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
            gl.readPixels(
              0,
              0,
              gl.drawingBufferWidth,
              gl.drawingBufferHeight,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              pixels,
            );
            resolve(pixels.filter((value, i) => i % 4 === 3 && value > 0).length);
          });
        }),
    );
  }
  assert.equal(await countPixels(), 0, "Hide all clears rendered mesh pixels");
  await showAll.click();
  await summary.getByText("2/2 visible", { exact: true }).waitFor();
  assert.equal(await first.getAttribute("aria-pressed"), "true");
  assert.equal(await second.getAttribute("aria-pressed"), "true");
  assert.equal(await showAll.isDisabled(), true);
  assert.ok((await countPixels()) > 100, "Show all restores rendered mesh pixels");
  await summary.click();
}

/**
 * Run a scenario group with timing and structured evidence recording.
 */
export async function runScenario(recorder, meta, fn) {
  const start = performance.now();
  try {
    const result = await fn();
    const durationMs = performance.now() - start;
    recorder.addScenario({
      ...meta,
      status: "passed",
      durationMs,
      observed:
        typeof meta.summarize === "function"
          ? meta.summarize(result)
          : "Scenario assertions passed",
    });
    return result;
  } catch (err) {
    const durationMs = performance.now() - start;
    const diagFile = recorder.writeDiagnostic(`${meta.group}-${meta.name}-error.json`, {
      name: meta.name,
      group: meta.group,
      error: err instanceof Error ? { message: err.message, stack: err.stack } : String(err),
    });
    recorder.addScenario({
      ...meta,
      status: "failed",
      durationMs,
      observed: err instanceof Error ? err.message : String(err),
      diagnostics: diagFile,
    });
    throw err;
  }
}
