import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectionKey } from "../lib/assets/quick-detection";
import { createQuickHandoffController } from "../lib/runtime/quick-handoff";
import {
  DEFAULT_TRANSFER_THROUGHPUT_BPS,
  estimateOperationDurationMs,
  LONG_OPERATION_THRESHOLD_MS,
  type QuickDocumentScope,
  type QuickHandoff,
  routeQuickOperation,
} from "../lib/runtime/quick-operation";

const MiB = 1024 * 1024;
const supported = { fileDestination: true, canOpenSidePanel: true };

it("routes based on 10-second duration threshold, capability, and predictably long work", () => {
  expect(LONG_OPERATION_THRESHOLD_MS).toBe(10_000);

  // Below 10 seconds (e.g. 50 MiB at 10 MiB/s = 5s) -> direct in Popup
  expect(
    routeQuickOperation(
      "popup",
      { needsFile: false, knownBytes: 50 * MiB },
      supported,
    ),
  ).toBe("direct");

  // Exactly 10 seconds (100 MiB at 10 MiB/s = 10,000ms) -> recommended in Popup
  expect(
    estimateOperationDurationMs({
      knownBytes: DEFAULT_TRANSFER_THROUGHPUT_BPS * 10,
    }),
  ).toBe(10_000);
  expect(
    routeQuickOperation(
      "popup",
      { needsFile: false, knownBytes: DEFAULT_TRANSFER_THROUGHPUT_BPS * 10 },
      supported,
    ),
  ).toBe("recommended");

  // Above 10 seconds -> recommended in Popup, direct in Side Panel
  expect(
    routeQuickOperation(
      "popup",
      { needsFile: false, knownBytes: 400 * MiB },
      supported,
    ),
  ).toBe("recommended");
  expect(
    routeQuickOperation(
      "sidepanel",
      { needsFile: true, knownBytes: 400 * MiB },
      supported,
    ),
  ).toBe("direct");

  // File destination required -> recommended on popup when supported, required when unsupported
  expect(
    routeQuickOperation("popup", { needsFile: true, knownBytes: 0 }, supported),
  ).toBe("recommended");
  expect(
    routeQuickOperation(
      "sidepanel",
      { needsFile: true, knownBytes: 0 },
      supported,
    ),
  ).toBe("direct");

  const unavailable = { ...supported, fileDestination: false };
  expect(
    routeQuickOperation(
      "popup",
      { needsFile: true, knownBytes: 0 },
      unavailable,
    ),
  ).toBe("required");
  expect(
    routeQuickOperation(
      "sidepanel",
      { needsFile: true, knownBytes: 0 },
      unavailable,
    ),
  ).toBe("unavailable");
  expect(
    routeQuickOperation(
      "popup",
      { needsFile: false, knownBytes: 0 },
      unavailable,
    ),
  ).toBe("direct");
});

describe("one-shot handoff", () => {
  const scope: QuickDocumentScope = {
    tabId: 7,
    windowId: 1,
    documentId: "abc-def",
    origin: "https://example.test",
    href: "https://example.test/fixture",
    generation: "a".repeat(32),
  };
  const offer: QuickHandoff = {
    scope,
    operation: "archive",
    sources: ["b".repeat(64), "c".repeat(64)],
    nonce: "39526546-84bc-4aa2-99fd-589450acb401",
  };

  const storage = new Map<string, unknown>();
  const getTab = vi.fn();
  const proof = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    storage.clear();
    storage.set(detectionKey(scope.tabId), scope.origin);
    getTab.mockReset().mockResolvedValue({
      active: true,
      url: scope.href,
      windowId: scope.windowId,
    });
    proof
      .mockReset()
      .mockResolvedValue([
        { frameId: 0, documentId: scope.documentId, result: scope },
      ]);
    vi.stubGlobal("chrome", {
      tabs: { get: getTab },
      scripting: { executeScript: proof },
      storage: {
        session: {
          get: async (key: string) => ({ [key]: storage.get(key) }),
          set: async (values: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(values))
              storage.set(key, value);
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

  it("survives worker replacement and serializes competing consumers", async () => {
    expect(await createQuickHandoffController().offer(offer)).toBe(true);
    const worker = createQuickHandoffController();
    expect(
      await Promise.all([worker.consume(scope), worker.consume(scope)]),
    ).toEqual([offer, null]);
    expect(proof).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: scope.tabId, documentIds: [scope.documentId] },
      }),
    );
  });

  it("rejects changed document, route, origin, window, grant, and observation generation", async () => {
    const worker = createQuickHandoffController();
    await worker.offer(offer);
    for (const changed of [
      { tabId: 8 },
      { windowId: 2 },
      { href: "https://example.test/new" },
      { href: "https://different.test/", origin: "https://different.test" },
      { documentId: "dead-beef" },
      { generation: "c".repeat(32) },
    ]) {
      expect(await worker.consume({ ...scope, ...changed })).toBeNull();
    }
    proof.mockRejectedValueOnce(new Error("No site access"));
    await expect(worker.consume(scope)).rejects.toThrow("No site access");
    storage.delete(detectionKey(scope.tabId));
    expect(await worker.consume(scope)).toBeNull();
  });

  it("preserves ordered frame digests and validates the bounded sequence descriptor", async () => {
    const worker = createQuickHandoffController();
    const sequence = {
      ...offer,
      sources: ["d", "b", "e", "c"].map((id) => id.repeat(64)),
      sequence: {
        name: "product_rotate",
        format: "png",
        width: 72,
        height: 72,
      },
    } as const;
    expect(await worker.offer(sequence)).toBe(true);
    expect(await worker.consume(scope)).toEqual(sequence);
    for (const invalid of [
      { ...sequence, operation: "media-save" },
      { ...sequence, sources: sequence.sources.slice(0, 3) },
      { ...sequence, sequence: { ...sequence.sequence, width: 400_000 } },
      { ...sequence, sequence: { ...sequence.sequence, name: "../private" } },
      { ...sequence, sequence: { ...sequence.sequence, format: "gif" } },
    ])
      expect(await worker.offer(invalid)).toBe(false);
  });

  it("preserves individual video track choices across one-shot handoff", async () => {
    const worker = createQuickHandoffController();
    for (const exportConfig of [
      { audioOnly: true, audioTrackId: "audio-1" },
      { videoOnly: true, variantId: "video-1" },
    ]) {
      const intent: QuickHandoff = {
        ...offer,
        operation: "hls-download",
        sources: [offer.sources[0]!],
        exportConfig,
      };
      expect(await worker.offer(intent)).toBe(true);
      expect(await worker.consume(scope)).toEqual(intent);
    }
    expect(
      await worker.offer({
        ...offer,
        operation: "hls-download",
        sources: [offer.sources[0]!],
        exportConfig: { audioOnly: true, videoOnly: true },
      }),
    ).toBe(false);
  });

  it("expires, cancels, and rejects malformed or duplicate selections", async () => {
    const worker = createQuickHandoffController();
    expect(
      await worker.offer({
        ...offer,
        sources: [offer.sources[0], offer.sources[0]],
      }),
    ).toBe(false);
    await worker.offer(offer);
    vi.advanceTimersByTime(60_001);
    expect(await worker.consume(scope)).toBeNull();
    await worker.offer(offer);
    await worker.cancel(scope.tabId, offer.nonce);
    expect(await worker.consume(scope)).toBeNull();
    await worker.offer(offer);
    await worker.clear(scope.tabId);
    expect(await worker.consume(scope)).toBeNull();
  });
});
