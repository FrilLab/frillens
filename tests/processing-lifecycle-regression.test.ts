import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyLargeRasterResult,
  validateLargeRasterUrl,
  verifyObservedAssetPreview,
} from "../lib/assets/large-raster";
import { waitForDownloadCompletion } from "../lib/assets/native-download";
import { SessionResourceBudget } from "../lib/runtime/budget";
import { withOperationTimeout } from "../lib/runtime/session";
import { assetWorker, ProcessingError } from "../lib/workers/client";
import type { Asset } from "../types/asset";

const raster: Asset = {
  id: 1,
  name: "large.png",
  format: "png",
  category: "image",
  size: null,
  observedSize: 10 * 1024 * 1024,
  readable: true,
  sources: ["dom"],
};

describe("processing lifecycle regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("ignores a stale read release after clear and key reuse", () => {
    const budget = new SessionResourceBudget();
    const previous = budget.reserveRead("read", 100);
    budget.clear();
    const current = budget.reserveRead("read", 200);
    previous?.release();
    expect(budget.snapshot().pendingBytes).toBe(200);
    expect(budget.snapshot().inFlightReads).toBe(1);
    current?.release();
    expect(budget.snapshot().pendingBytes).toBe(0);
  });

  it("does not release a replacement GPU estimate", () => {
    const budget = new SessionResourceBudget();
    const previous = budget.reserveGpuEstimate("gpu", "gpu_texture", 100);
    const current = budget.reserveGpuEstimate("gpu", "gpu_render_target", 200);
    previous?.release();
    expect(budget.snapshot().estimatedGpuRenderTargetBytes).toBe(200);
    current?.release();
    expect(budget.snapshot().estimatedGpuRenderTargetBytes).toBe(0);
  });

  it("rejects non-finite sizes without poisoning accounting", () => {
    const budget = new SessionResourceBudget();
    expect(budget.reserveRead("read", NaN)).toBeNull();
    expect(budget.reserveGpuEstimate("gpu", "gpu_texture", NaN)).toBeNull();
    expect(budget.commit("blob", NaN, "original")).toBe(false);
    expect(budget.snapshot().pendingBytes).toBe(0);
    expect(budget.snapshot().retainedBytes).toBe(0);
  });

  it("consumes a late rejection when the operation is already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const work = Promise.reject(new Error("late browser failure"));
    await expect(
      withOperationTimeout(work, 1000, controller.signal),
    ).rejects.toMatchObject({ reason: "cancelled" });
  });

  it("does not validate a partial raster response as the full source", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(new Uint8Array(10), { status: 206 }));
    vi.stubGlobal("fetch", fetchMock);
    const worker = vi.spyOn(assetWorker, "run");
    await expect(
      validateLargeRasterUrl(
        "https://example.test/large.png",
        "png",
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
    expect(worker).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it("releases a streaming fetch when Worker admission fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(new Uint8Array(10), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(assetWorker, "run").mockRejectedValue(
      new ProcessingError("limit"),
    );
    await expect(
      validateLargeRasterUrl(
        "https://example.test/large.png",
        "png",
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "limit" });
    expect(fetchMock.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it("records a failed known-large stream instead of leaving it pending", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));
    let latest = raster;
    await verifyObservedAssetPreview({
      asset: raster,
      scanned: true,
      activeOrigin: "https://example.test",
      observed: { url: "https://example.test/large.png", dom: true },
      attempts: new Set(),
      signal: new AbortController().signal,
      isCurrent: () => true,
      readComplete: vi.fn(),
      getLatestAsset: () => latest,
      applyUpdate: (updated) => {
        latest = updated;
      },
    });
    expect(latest.status).toBe("source_unavailable");
    expect(latest.diagnostic?.reason).toBe("stream_unavailable");
  });

  it("marks an incomplete Worker result without claiming verification", () => {
    const result = applyLargeRasterResult(raster, {
      status: "incomplete",
      bytes: 10,
      width: 0,
      height: 0,
      frames: 0,
      bitDepth: 0,
      alpha: null,
      decodedBytesEstimate: 0,
    });
    expect(result.status).toBe("source_unavailable");
    expect(result.diagnostic?.reason).toBe("incomplete_response");
    expect(result.formatConfidence).not.toBe("confirmed");
  });

  it("does not overlap download status requests when Chrome stalls", async () => {
    vi.useFakeTimers();
    const search = vi.fn(() => new Promise(() => {}));
    const cancel = vi.fn().mockResolvedValue(undefined);
    const removeListener = vi.fn();
    vi.stubGlobal("chrome", {
      downloads: {
        search,
        cancel,
        onChanged: { addListener: vi.fn(), removeListener },
      },
    });
    const controller = new AbortController();
    const result = expect(
      waitForDownloadCompletion(42, controller.signal, 10_000, true, vi.fn()),
    ).rejects.toThrow("download_cancelled");
    await vi.advanceTimersByTimeAsync(3000);
    expect(search).toHaveBeenCalledOnce();
    controller.abort();
    await result;
    expect(cancel).toHaveBeenCalledWith(42);
    expect(removeListener).toHaveBeenCalledOnce();
  });
});
