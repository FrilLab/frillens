// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadsPanel } from "../components/assets/downloads-panel";
import { detectionKey } from "../lib/assets/quick-detection";
import { OperationClient } from "../lib/runtime/operation-client";
import {
  createOperationCoordinator,
  OPERATIONS_STORAGE_NAMESPACE,
} from "../lib/runtime/operation-coordinator";
import {
  computeOperationPercent,
  mergeOperationUpdate,
  TransferRateTracker,
  videoJobToOperationProgress,
} from "../lib/runtime/operation-progress";
import { createQuickHandoffController } from "../lib/runtime/quick-handoff";
import {
  estimateOperationDurationMs,
  LONG_OPERATION_THRESHOLD_MS,
  type QuickDocumentScope,
  type QuickHandoff,
  routeQuickOperation,
} from "../lib/runtime/quick-operation";
import type { OperationProgress } from "../types/operation";
import type { DownloadJob } from "../types/video";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const MiB = 1024 * 1024;
const cap = { fileDestination: true, canOpenSidePanel: true };

describe("10-second operation routing", () => {
  it("routes below, at, and above 10 seconds accurately", () => {
    expect(LONG_OPERATION_THRESHOLD_MS).toBe(10_000);

    // Below 10s (9s with measured throughput)
    expect(
      estimateOperationDurationMs({
        knownBytes: 9 * MiB,
        measuredThroughputBytesPerSec: 1 * MiB,
      }),
    ).toBe(9_000);
    expect(
      routeQuickOperation(
        "popup",
        { knownBytes: 9 * MiB, measuredThroughputBytesPerSec: 1 * MiB },
        cap,
      ),
    ).toBe("direct");

    // Exactly 10s
    expect(
      estimateOperationDurationMs({
        knownBytes: 10 * MiB,
        measuredThroughputBytesPerSec: 1 * MiB,
      }),
    ).toBe(10_000);
    expect(
      routeQuickOperation(
        "popup",
        { knownBytes: 10 * MiB, measuredThroughputBytesPerSec: 1 * MiB },
        cap,
      ),
    ).toBe("recommended");

    // Above 10s
    expect(
      routeQuickOperation(
        "popup",
        { knownBytes: 15 * MiB, measuredThroughputBytesPerSec: 1 * MiB },
        cap,
      ),
    ).toBe("recommended");
  });

  it("handles unknown duration and unknown/zero file size honestly", () => {
    expect(estimateOperationDurationMs({})).toBeNull();
    expect(estimateOperationDurationMs({ knownBytes: 0 })).toBeNull();
    expect(
      routeQuickOperation("popup", { knownBytes: 0, needsFile: false }, cap),
    ).toBe("direct");
  });

  it("routes predictably long operations immediately to Side Panel", () => {
    for (const req of [
      { operation: "hls-download" as const },
      { operation: "dash-download" as const },
      { operation: "live-recording" as const },
      { operation: "media-mux" as const },
      { protocol: "hls" as const },
      { protocol: "dash" as const },
      { isLive: true },
      { requiresMuxing: true },
      { needsFile: true },
      { expensiveProcessing: true },
      { fileCount: 45, requiresCompression: true },
      { segmentCount: 35 },
      { previousDurationMs: 12_000 },
    ]) {
      expect(routeQuickOperation("popup", req, cap)).toBe("recommended");
      expect(routeQuickOperation("sidepanel", req, cap)).toBe("direct");
    }
  });
});

describe("operation progress math, rate tracker, and video adapter", () => {
  it("keeps unknown and zero-byte progress indeterminate and caps active at 99%", () => {
    expect(
      computeOperationPercent({
        stage: "downloading",
        completedBytes: 0,
        totalBytes: 0,
      }),
    ).toBeUndefined();
    expect(
      computeOperationPercent({
        stage: "downloading",
        completedBytes: 1024,
      }),
    ).toBeUndefined();
    expect(
      computeOperationPercent({
        stage: "muxing",
        completedBytes: 5000,
        totalBytes: 5000,
      }),
    ).toBe(99);
    expect(
      computeOperationPercent({
        stage: "completed",
        completedBytes: 5000,
        totalBytes: 5000,
      }),
    ).toBe(100);
  });

  it("computes measured transfer rate and ETA only with reliable samples", () => {
    const tracker = new TransferRateTracker();
    tracker.record(0, 1000);
    expect(tracker.rate()).toBeUndefined();
    expect(tracker.etaSeconds(0, 10 * MiB)).toBeUndefined();

    // Too short window (<500ms)
    tracker.record(1 * MiB, 1200);
    expect(tracker.rate()).toBeUndefined();

    // Reliable window (1s elapsed, 2 MiB transferred -> 2 MiB/s)
    tracker.record(2 * MiB, 2000);
    expect(tracker.rate()).toBe(2 * MiB);
    expect(tracker.etaSeconds(2 * MiB, 10 * MiB)).toBe(4);
    expect(tracker.etaSeconds(2 * MiB, undefined)).toBeUndefined();
  });

  it("prevents cancelled operations from being overwritten as completed", () => {
    const cancelled: OperationProgress = {
      id: "op-1",
      name: "clip.mp4",
      kind: "video-download",
      stage: "cancelled",
      startedAt: 100,
      updatedAt: 200,
      cancellable: false,
    };
    const merged = mergeOperationUpdate(cancelled, {
      ...cancelled,
      stage: "completed",
      progress: 100,
      updatedAt: 300,
    });
    expect(merged.stage).toBe("cancelled");
  });

  it("adapts existing VideoDownloadManager DownloadJob to OperationProgress", () => {
    const job: DownloadJob = {
      id: "vdl-1",
      assetId: "vid-1",
      tabId: 4,
      status: "muxing",
      protocol: "hls",
      filename: "stream.mp4",
      outputFormat: "mp4",
      downloadedBytes: 20 * MiB,
      totalBytes: 20 * MiB,
      completedSegments: 10,
      totalSegments: 10,
      transferRate: 4 * MiB,
      estimatedRemainingTime: 5,
      canPause: false,
      canResume: false,
      createdAt: 1000,
      updatedAt: 2000,
    };
    const op = videoJobToOperationProgress(job);
    expect(op.id).toBe("vdl-1");
    expect(op.kind).toBe("hls-download");
    expect(op.stage).toBe("muxing");
    expect(op.unit).toBe("segments");
    expect(op.progress).toBe(99);
    expect(op.cancellable).toBe(true);
    expect(op.canPause).toBe(false);
  });
});

describe("OperationCoordinator native tracking, reconciliation, cancellation, and SW restart", () => {
  const storage = new Map<string, unknown>();
  let downloadChangedListeners: Array<
    (delta: chrome.downloads.DownloadDelta) => void
  > = [];
  let searchImpl = vi.fn();
  let cancelImpl = vi.fn();
  let openImpl = vi.fn();
  let showImpl = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    storage.clear();
    downloadChangedListeners = [];
    searchImpl = vi.fn().mockResolvedValue([]);
    cancelImpl = vi.fn().mockResolvedValue(undefined);
    openImpl = vi.fn();
    showImpl = vi.fn();
    vi.stubGlobal("chrome", {
      downloads: {
        search: searchImpl,
        cancel: cancelImpl,
        open: openImpl,
        show: showImpl,
        onChanged: {
          addListener: (
            fn: (delta: chrome.downloads.DownloadDelta) => void,
          ) => {
            downloadChangedListeners.push(fn);
          },
          removeListener: (
            fn: (delta: chrome.downloads.DownloadDelta) => void,
          ) => {
            downloadChangedListeners = downloadChangedListeners.filter(
              (l) => l !== fn,
            );
          },
        },
      },
      storage: {
        session: {
          get: async (key: string) => ({ [key]: storage.get(key) }),
          set: async (values: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(values)) storage.set(k, v);
          },
          remove: async (key: string) => {
            storage.delete(key);
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retains older active operations while pruning terminal history", async () => {
    const coordinator = createOperationCoordinator();
    try {
      await coordinator.upsert({
        id: "active",
        name: "active.mp4",
        kind: "video-download",
        stage: "downloading",
        startedAt: 0,
        updatedAt: 0,
        cancellable: true,
      });
      for (let i = 1; i <= 75; i++) {
        await coordinator.upsert({
          id: `done-${i}`,
          name: "done.png",
          kind: "image-download",
          stage: "completed",
          startedAt: i,
          updatedAt: i,
          cancellable: false,
        });
      }
      const operations = await coordinator.list();
      expect(operations).toHaveLength(51);
      expect(operations.some((op) => op.id === "active")).toBe(true);
      expect(operations.some((op) => op.id === "done-1")).toBe(false);
    } finally {
      coordinator.dispose();
    }
  });

  it("tracks only FrilLens-initiated downloads via onChanged + bounded search polling and stops on completion", async () => {
    const coordinator = createOperationCoordinator({
      pollIntervalMs: 500,
      writeThrottleMs: 100,
    });
    const now = Date.now();
    await coordinator.upsert({
      id: "op-dl",
      name: "video.mp4",
      kind: "video-download",
      stage: "downloading",
      startedAt: now,
      updatedAt: now,
      cancellable: true,
    });

    searchImpl.mockResolvedValue([
      {
        id: 42,
        state: "in_progress",
        bytesReceived: 5 * MiB,
        totalBytes: 20 * MiB,
      },
    ]);
    await coordinator.attachBrowserDownload("op-dl", 42);

    // Unrelated browser download ID 999 must be ignored
    for (const listener of downloadChangedListeners) {
      listener({ id: 999, state: { current: "complete" } });
    }
    expect((await coordinator.list())[0]?.stage).toBe("downloading");

    // Advance timer for bounded polling
    searchImpl.mockResolvedValue([
      {
        id: 42,
        state: "in_progress",
        bytesReceived: 10 * MiB,
        totalBytes: 20 * MiB,
      },
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    const mid = (await coordinator.list())[0];
    expect(mid?.completedBytes).toBe(10 * MiB);
    expect(mid?.progress).toBe(50);
    expect(mid?.transferRate).toBeGreaterThan(0);

    // Complete via onChanged
    searchImpl.mockResolvedValue([
      {
        id: 42,
        state: "complete",
        bytesReceived: 20 * MiB,
        totalBytes: 20 * MiB,
      },
    ]);
    for (const listener of downloadChangedListeners) {
      listener({ id: 42, state: { current: "complete" } });
    }
    await vi.advanceTimersByTimeAsync(50);
    const done = (await coordinator.list())[0];
    expect(done?.stage).toBe("completed");
    expect(done?.progress).toBe(100);
    expect(done?.cancellable).toBe(false);

    // Polling stops once terminal
    const callsAfterComplete = searchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(searchImpl.mock.calls.length).toBe(callsAfterComplete);

    // Eligible completed download supports openFile & showInFolder
    expect(await coordinator.openFile("op-dl")).toBe(true);
    expect(openImpl).toHaveBeenCalledWith(42);
    expect(await coordinator.showInFolder("op-dl")).toBe(true);
    expect(showImpl).toHaveBeenCalledWith(42);

    coordinator.dispose();
  });

  it("cancels active native download and prevents late completion overwrite", async () => {
    const coordinator = createOperationCoordinator();
    const now = Date.now();
    await coordinator.upsert({
      id: "op-cancel",
      name: "archive.zip",
      kind: "zip-export",
      stage: "saving",
      startedAt: now,
      updatedAt: now,
      cancellable: true,
    });
    searchImpl.mockResolvedValue([
      { id: 77, state: "in_progress", bytesReceived: 1000, totalBytes: 5000 },
    ]);
    await coordinator.attachBrowserDownload("op-cancel", 77);

    const cancelled = await coordinator.cancel("op-cancel");
    expect(cancelled?.stage).toBe("cancelled");
    expect(cancelImpl).toHaveBeenCalledWith(77);

    // Late completion upsert must not overwrite cancelled status
    await coordinator.upsert({
      id: "op-cancel",
      name: "archive.zip",
      kind: "zip-export",
      stage: "completed",
      startedAt: now,
      updatedAt: now + 1000,
      cancellable: false,
    });
    expect((await coordinator.list())[0]?.stage).toBe("cancelled");
    coordinator.dispose();
  });

  it("reconciles native downloads and marks orphaned non-native ops interrupted after SW restart", async () => {
    const now = Date.now();
    storage.set(OPERATIONS_STORAGE_NAMESPACE, [
      {
        id: "native-active",
        name: "movie.mp4",
        kind: "video-download",
        stage: "downloading",
        browserDownloadId: 101,
        startedAt: now - 5000,
        updatedAt: now - 1000,
        cancellable: true,
      },
      {
        id: "zip-active",
        name: "assets.zip",
        kind: "zip-export",
        stage: "compressing",
        startedAt: now - 4000,
        updatedAt: now - 1000,
        cancellable: true,
      },
    ]);

    searchImpl.mockResolvedValue([
      {
        id: 101,
        state: "in_progress",
        bytesReceived: 12 * MiB,
        totalBytes: 24 * MiB,
      },
    ]);

    // Simulate new service worker instance
    const restarted = createOperationCoordinator();
    const ops = await restarted.hydrateAndReconcile();
    const nativeOp = ops.find((o) => o.id === "native-active");
    const zipOp = ops.find((o) => o.id === "zip-active");

    expect(nativeOp?.stage).toBe("downloading");
    expect(nativeOp?.completedBytes).toBe(12 * MiB);
    expect(nativeOp?.progress).toBe(50);

    expect(zipOp?.stage).toBe("interrupted");
    expect(zipOp?.cancellable).toBe(false);
    expect(zipOp?.error).toBe("operationInterruptedRestart");
    restarted.dispose();
  });

  it("handles browser download interruption accurately", async () => {
    const coordinator = createOperationCoordinator();
    const now = Date.now();
    await coordinator.upsert({
      id: "op-int",
      name: "big.bin",
      kind: "video-download",
      stage: "downloading",
      startedAt: now,
      updatedAt: now,
      cancellable: true,
    });
    searchImpl.mockResolvedValue([
      {
        id: 55,
        state: "interrupted",
        error: "NETWORK_FAILED",
        bytesReceived: 500,
        totalBytes: 5000,
      },
    ]);
    await coordinator.attachBrowserDownload("op-int", 55);
    const op = (await coordinator.list())[0];
    expect(op?.stage).toBe("interrupted");
    expect(op?.retryable).toBe(true);
    coordinator.dispose();
  });
});

describe("Safe running-operation handoff and export config preservation", () => {
  const scope: QuickDocumentScope = {
    tabId: 9,
    windowId: 2,
    documentId: "dec-1234",
    origin: "https://example.test",
    href: "https://example.test/page",
    generation: "a".repeat(32),
  };
  const storage = new Map<string, unknown>();

  beforeEach(() => {
    storage.clear();
    storage.set(detectionKey(scope.tabId), scope.origin);
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn().mockResolvedValue({
          active: true,
          url: scope.href,
          windowId: scope.windowId,
        }),
      },
      scripting: {
        executeScript: vi
          .fn()
          .mockResolvedValue([
            { frameId: 0, documentId: scope.documentId, result: scope },
          ]),
      },
      storage: {
        session: {
          get: async (key: string) => ({ [key]: storage.get(key) }),
          set: async (values: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(values)) storage.set(k, v);
          },
          remove: async (key: string) => {
            storage.delete(key);
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("transfers running operationId once without duplication and rejects cross-tab consumption", async () => {
    const controller = createQuickHandoffController();
    const offer: QuickHandoff = {
      scope,
      operation: "download-handoff",
      operationId: "op-running-1",
      sources: [],
      nonce: "39526546-84bc-4aa2-99fd-589450acb401",
    };
    expect(await controller.offer(offer)).toBe(true);

    // Cross-tab consumption rejected
    expect(await controller.consume({ ...scope, tabId: 99 })).toBeNull();

    // Atomic one-shot consume prevents duplicate execution
    const [first, second] = await Promise.all([
      controller.consume(scope),
      controller.consume(scope),
    ]);
    expect(first).toEqual(offer);
    expect(second).toBeNull();
  });

  it("preserves exportConfig and rejects invalid exportConfig", async () => {
    const controller = createQuickHandoffController();
    const valid: QuickHandoff = {
      scope,
      operation: "archive",
      sources: ["d".repeat(64)],
      nonce: "39526546-84bc-4aa2-99fd-589450acb402",
      exportConfig: {
        safeMode: false,
        filename: "bundle.zip",
      },
    };
    expect(await controller.offer(valid)).toBe(true);
    expect(await controller.consume(scope)).toEqual(valid);

    // Path traversal filename in exportConfig must be rejected
    expect(
      await controller.offer({
        ...valid,
        exportConfig: { filename: "../evil.zip" },
      }),
    ).toBe(false);
  });
});

describe("DownloadsPanel UI and 10-second Popup handoff prompt", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.stubGlobal("chrome", {
      i18n: {
        getMessage: (key: string, sub?: string | string[]) =>
          sub ? `${key}:${Array.isArray(sub) ? sub.join(",") : sub}` : key,
      },
    });
  });

  afterEach(() => {
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders determinate/indeterminate progressbars and shows Continue in Side Panel after 10 seconds in Popup", async () => {
    const start = Date.now();
    const ops: OperationProgress[] = [
      {
        id: "op-det",
        name: "sample-video.mp4",
        kind: "video-download",
        stage: "downloading",
        completedBytes: 128 * MiB,
        totalBytes: 200 * MiB,
        progress: 64,
        transferRate: 8 * MiB,
        estimatedRemainingSeconds: 9,
        startedAt: start,
        updatedAt: start,
        cancellable: true,
      },
      {
        id: "op-indet",
        name: "unknown-stream.mp4",
        kind: "video-download",
        stage: "downloading",
        startedAt: start,
        updatedAt: start,
        cancellable: true,
      },
    ];

    const onContinue = vi.fn();
    const onCancel = vi.fn();
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DownloadsPanel
          operations={ops}
          surface="popup"
          canOpenSidePanel={true}
          canRetry={() => false}
          onCancel={onCancel}
          onRetry={() => {}}
          onOpenFile={() => {}}
          onShowInFolder={() => {}}
          onClearCompleted={() => {}}
          onContinueInSidePanel={onContinue}
          onClose={() => {}}
        />,
      );
    });

    const bars = container.querySelectorAll('[role="progressbar"]');
    expect(bars.length).toBe(2);
    expect(bars[0]?.getAttribute("aria-valuenow")).toBe("64");
    // Indeterminate bar must omit aria-valuenow (no fake percentage)
    expect(bars[1]?.getAttribute("aria-valuenow")).toBeNull();

    // Before 10s: Continue in Side Panel must NOT appear
    expect(container.textContent).not.toContain("operationContinueInSidePanel");

    // Advance 10 seconds -> compact Continue in Side Panel action appears
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    const handoffButtons = Array.from(
      container.querySelectorAll("button"),
    ).filter((btn) =>
      btn.textContent?.includes("operationContinueInSidePanel"),
    );
    expect(handoffButtons.length).toBe(2);

    // Clicking invokes handoff in user gesture
    await act(async () => {
      handoffButtons[0]?.click();
    });
    expect(onContinue).toHaveBeenCalledWith(ops[0]);

    await act(async () => {
      root.unmount();
    });
  });

  it("bounds local retry history and releases terminal abort listeners", async () => {
    vi.stubGlobal("chrome", {
      runtime: { sendMessage: vi.fn().mockResolvedValue(null) },
    });
    const client = new OperationClient();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const active = client.start({ name: "active", kind: "video-download" });
    const retry = vi.fn();
    for (let i = 0; i < 75; i++) {
      const op = client.start({
        id: `retry-${i}`,
        name: "failed.mp4",
        kind: "video-download",
        onRetry: retry,
        signal: controller.signal,
      });
      client.fail(op.id, "failure");
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(client.list()).toHaveLength(51);
    expect(client.get(active.id)).toBeDefined();
    expect(client.canRetry("retry-0")).toBe(false);
    expect(client.canRetry("retry-74")).toBe(true);
    expect(remove).toHaveBeenCalledTimes(75);
    await client.clearCompleted();
    expect(client.list().map((op) => op.id)).toEqual([active.id]);
    expect(client.canRetry("retry-74")).toBe(false);
    client.dispose();
    expect(client.list()).toHaveLength(0);
  });

  it("propagates local cancellation when OperationClient.cancel is called", async () => {
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: vi.fn().mockResolvedValue(null),
      },
      storage: {
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    });
    const client = new OperationClient();
    const abortController = new AbortController();
    const retry = vi.fn();
    const op = client.start({
      name: "textures.zip",
      kind: "zip-export",
      stage: "compressing",
      totalUnits: 10,
      unit: "files",
      signal: abortController.signal,
      onCancel: () => abortController.abort(),
      onRetry: retry,
    });
    expect(client.get(op.id)?.stage).toBe("compressing");
    await client.cancel(op.id);
    expect(abortController.signal.aborted).toBe(true);
    expect(client.get(op.id)?.stage).toBe("cancelled");
    expect(client.retry(op.id)).toBe(true);
    expect(retry).toHaveBeenCalledTimes(1);
    client.dispose();
  });
});
