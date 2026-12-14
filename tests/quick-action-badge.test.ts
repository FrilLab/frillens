import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectionKey } from "../lib/assets/quick-detection";
import {
  BADGE_BACKGROUND_COLOR,
  BADGE_TEXT_COLOR,
  badgeKey,
  countDetectedAssets,
  createBadgePublisher,
  createQuickActionBadgeController,
  formatActionTitle,
  formatBadgeCount,
  QUICK_BADGE_MESSAGE,
} from "../lib/runtime/quick-action-badge";
import type { QuickDocumentScope } from "../lib/runtime/quick-operation";
import type { Asset } from "../types/asset";

const GEN_A = "0123456789abcdef0123456789abcdef";
const GEN_B = "fedcba9876543210fedcba9876543210";

function makeScope(
  overrides: Partial<QuickDocumentScope> = {},
): QuickDocumentScope {
  const origin = overrides.origin ?? "https://example.test";
  return {
    tabId: 1,
    windowId: 10,
    documentId: "deadbeef-1111",
    origin,
    href: `${origin}/page`,
    generation: GEN_A,
    ...overrides,
  };
}

function makeAsset(id: number, overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    category: "image",
    format: "png",
    name: `asset-${id}.png`,
    size: 128,
    sources: ["dom"],
    ...overrides,
  };
}

describe("toolbar asset count badge formatting and counting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("formats exact counts 0..9999 and compact <=4-char counts for larger values", () => {
    const cases: [number, string][] = [
      [0, "0"],
      [1, "1"],
      [9, "9"],
      [99, "99"],
      [100, "100"],
      [101, "101"],
      [999, "999"],
      [1000, "1000"],
      [1024, "1024"],
      [4096, "4096"],
      [9999, "9999"],
      [10_000, "10k"],
      [12_345, "12k"],
      [99_999, "99k"],
      [100_000, "100k"],
      [999_999, "999k"],
      [1_000_000, "1M"],
      [999_999_999, "999M"],
      [1_000_000_000, "1G"],
      [10_000_000_000_000, "999G"],
    ];
    for (const [count, expected] of cases) {
      const formatted = formatBadgeCount(count);
      expect(formatted).toBe(expected);
      expect(formatted.length).toBeLessThanOrEqual(4);
    }
    expect(formatBadgeCount(-1)).toBe("");
    expect(formatBadgeCount(Number.NaN)).toBe("");
    expect(formatBadgeCount(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatBadgeCount(12.5)).toBe("");
  });

  it("counts all distinct non-media registered assets regardless of verification status or grouping", () => {
    const mixed: Asset[] = [
      makeAsset(1, { status: "ready", formatConfidence: "confirmed" }),
      makeAsset(2, {
        category: "model",
        format: "glb",
        status: "ready",
        formatConfidence: "confirmed",
      }),
      makeAsset(3, { status: "source_unavailable" }),
      makeAsset(4),
      makeAsset(5, { status: "loading" }),
      makeAsset(6, { status: "export_restricted" }),
      makeAsset(7, { status: "rendering_failed" }),
      makeAsset(8, { status: "size_limit_exceeded" }),
      makeAsset(9, { declaredImage: { width: 1200 } }),
      // Grouped font family members count by canonical asset entries, never double-counted.
      makeAsset(10, {
        category: "font",
        format: "woff2",
        fontFace: {
          family: "Inter",
          weight: 400,
          style: "normal",
          sampleCoverage: "Latin",
          origin: "https://example.test",
        },
      }),
      makeAsset(11, {
        category: "font",
        format: "woff2",
        fontFace: {
          family: "Inter",
          weight: 700,
          style: "normal",
          sampleCoverage: "Latin",
          origin: "https://example.test",
        },
      }),
      // SVG sprite counts as a single canonical asset.
      makeAsset(12, { category: "vector", format: "svg", name: "sprite.svg" }),
      // Retired video/audio categories outside public scope are excluded defensively.
      makeAsset(13, { category: "video", format: "mp4" }),
      makeAsset(14, { category: "audio", format: "mp3" }),
    ];
    expect(countDetectedAssets(mixed)).toBe(12);

    // Verification status transitions without adding/removing assets keep the same count.
    const afterVerification = mixed.map((asset) =>
      asset.id === 4 || asset.id === 5
        ? {
            ...asset,
            status: "ready" as const,
            formatConfidence: "confirmed" as const,
          }
        : asset,
    );
    expect(countDetectedAssets(afterVerification)).toBe(12);
  });

  it("formats localized action titles with exact counts", () => {
    vi.stubGlobal("chrome", {
      i18n: {
        getMessage: vi.fn((key: string, subs?: string[]) => {
          if (key === "extensionName") return "FrilLens";
          if (key === "actionTitleDetecting")
            return "FrilLens — Detection ON (open to inspect assets)";
          if (key === "actionTitleDetectedCount")
            return `FrilLens — ${subs?.[0]} detected assets (last confirmed)`;
          if (key === "actionTitleDetectedCountScanning")
            return `FrilLens — ${subs?.[0]} detected assets (scanning)`;
          return "";
        }),
      },
    });
    expect(formatActionTitle(false)).toBe("FrilLens");
    expect(formatActionTitle(true)).toBe(
      "FrilLens — Detection ON (open to inspect assets)",
    );
    expect(formatActionTitle(true, 0, false)).toBe(
      "FrilLens — 0 detected assets (last confirmed)",
    );
    expect(formatActionTitle(true, 12_345, false)).toBe(
      `FrilLens — ${(12_345).toLocaleString()} detected assets (last confirmed)`,
    );
    expect(formatActionTitle(true, 250, true)).toBe(
      "FrilLens — 250 detected assets (scanning)",
    );
  });
});

describe("quick action badge controller lifecycle and security", () => {
  const storage = new Map<string, unknown>();
  const tabs = new Map<
    number,
    {
      windowId: number;
      url?: string;
      pendingUrl?: string;
      status?: "loading" | "complete";
    }
  >();
  let liveIdentity: {
    frameId: number;
    documentId: string;
    result: { origin: string; href: string; generation: string } | null;
  } | null = null;

  const setIcon = vi.fn(async () => {});
  const setBadgeText = vi.fn(async () => {});
  const setBadgeBackgroundColor = vi.fn(async () => {});
  const setBadgeTextColor = vi.fn(async () => {});
  const setTitle = vi.fn(async () => {});
  const executeScript = vi.fn(async () => (liveIdentity ? [liveIdentity] : []));

  beforeEach(() => {
    storage.clear();
    tabs.clear();
    setIcon.mockClear();
    setBadgeText.mockClear();
    setBadgeBackgroundColor.mockClear();
    setBadgeTextColor.mockClear();
    setTitle.mockClear();
    executeScript.mockReset();
    executeScript.mockImplementation(async () =>
      liveIdentity ? [liveIdentity] : [],
    );

    tabs.set(1, {
      windowId: 10,
      url: "https://example.test/page",
      status: "complete",
    });
    tabs.set(2, {
      windowId: 10,
      url: "https://other.test/",
      status: "complete",
    });
    liveIdentity = {
      frameId: 0,
      documentId: "deadbeef-1111",
      result: {
        origin: "https://example.test",
        href: "https://example.test/page",
        generation: GEN_A,
      },
    };

    const bitmap = { close: vi.fn() };
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      blob: async () => new Blob(),
    }));
    vi.stubGlobal("createImageBitmap", async () => bitmap);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return {
            drawImage() {},
            getImageData() {
              return { data: new Uint8ClampedArray([17, 134, 206, 255]) };
            },
          };
        }
      },
    );
    vi.stubGlobal("chrome", {
      action: {
        setIcon,
        setBadgeText,
        setBadgeBackgroundColor,
        setBadgeTextColor,
        setTitle,
      },
      i18n: {
        getMessage: (key: string, subs?: string[]) => {
          if (key === "extensionName") return "FrilLens";
          if (key === "actionTitleDetecting") return "FrilLens — Detecting";
          if (key === "actionTitleDetectedCount")
            return `FrilLens — ${subs?.[0]} assets`;
          if (key === "actionTitleDetectedCountScanning")
            return `FrilLens — ${subs?.[0]} assets (scanning)`;
          return "";
        },
      },
      runtime: {
        getURL: (path: string) => `chrome-extension://test${path}`,
      },
      tabs: {
        get: vi.fn(async (id: number) => tabs.get(id)),
      },
      scripting: { executeScript },
      storage: {
        session: {
          get: vi.fn(async (key: string | null) =>
            key === null
              ? Object.fromEntries(storage)
              : { [key]: storage.get(key) },
          ),
          set: vi.fn(async (values: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(values)) storage.set(k, v);
          }),
          remove: vi.fn(async (key: string) => {
            storage.delete(key);
          }),
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("displays 0 and >100 counts with FrilLab blue styling and suppresses redundant updates", async () => {
    const controller = createQuickActionBadgeController();
    const scope = makeScope();
    storage.set(detectionKey(1), "https://example.test");

    await controller.setEnabled(1, true);
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 1, text: "" });
    expect(setTitle).toHaveBeenLastCalledWith({
      tabId: 1,
      title: "FrilLens — Detecting",
    });

    // Authoritative 0-asset snapshot displays "0".
    expect(await controller.updateCount(scope, 0, false)).toBe(true);
    expect(setBadgeBackgroundColor).toHaveBeenCalledWith({
      tabId: 1,
      color: BADGE_BACKGROUND_COLOR,
    });
    expect(setBadgeTextColor).toHaveBeenCalledWith({
      tabId: 1,
      color: BADGE_TEXT_COLOR,
    });
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 1, text: "0" });

    // Progressive updates 250 -> 1024 -> 12345.
    expect(await controller.updateCount(scope, 250, true)).toBe(true);
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 1, text: "250" });
    expect(setTitle).toHaveBeenLastCalledWith({
      tabId: 1,
      title: "FrilLens — 250 assets (scanning)",
    });

    // Redundant update (e.g., Popup + Side Panel publishing identical count) is suppressed.
    const callsBefore = setBadgeText.mock.calls.length;
    const scriptCallsBefore = executeScript.mock.calls.length;
    expect(await controller.updateCount(scope, 250, true)).toBe(true);
    expect(setBadgeText.mock.calls.length).toBe(callsBefore);
    expect(executeScript.mock.calls.length).toBe(scriptCallsBefore);

    expect(await controller.updateCount(scope, 1024, false)).toBe(true);
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 1, text: "1024" });
    expect(await controller.updateCount(scope, 12_345, false)).toBe(true);
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 1, text: "12k" });
    expect(setTitle).toHaveBeenLastCalledWith({
      tabId: 1,
      title: `FrilLens — ${(12_345).toLocaleString()} assets`,
    });
  });

  it("isolates multiple tabs and clears badge on OFF or navigation without leaking stale updates", async () => {
    const controller = createQuickActionBadgeController();
    storage.set(detectionKey(1), "https://example.test");
    storage.set(detectionKey(2), "https://other.test");

    expect(
      await controller.updateCount(makeScope({ tabId: 1 }), 140, false),
    ).toBe(true);

    liveIdentity = {
      frameId: 0,
      documentId: "deadbeef-2222",
      result: {
        origin: "https://other.test",
        href: "https://other.test/",
        generation: GEN_B,
      },
    };
    expect(
      await controller.updateCount(
        makeScope({
          tabId: 2,
          documentId: "deadbeef-2222",
          origin: "https://other.test",
          href: "https://other.test/",
          generation: GEN_B,
        }),
        7,
        false,
      ),
    ).toBe(true);
    expect(setBadgeText).toHaveBeenCalledWith({ tabId: 1, text: "140" });
    expect(setBadgeText).toHaveBeenCalledWith({ tabId: 2, text: "7" });

    // Turning OFF tab 1 clears only tab 1; tab 2 remains intact.
    storage.delete(detectionKey(1));
    await controller.setEnabled(1, false);
    expect(setBadgeText).toHaveBeenLastCalledWith({ tabId: 1, text: "" });
    expect(storage.has(badgeKey(1))).toBe(false);
    expect(storage.has(badgeKey(2))).toBe(true);

    // Stale async update from old generation or old document is rejected after navigation.
    storage.set(detectionKey(1), "https://example.test");
    await controller.clearCount(1);
    liveIdentity = {
      frameId: 0,
      documentId: "deadbeef-0002",
      result: {
        origin: "https://example.test",
        href: "https://example.test/page",
        generation: GEN_B,
      },
    };
    expect(
      await controller.updateCount(
        makeScope({ tabId: 1, documentId: "deadbeef-1111", generation: GEN_A }),
        140,
        false,
      ),
    ).toBe(false);
    expect(storage.has(badgeKey(1))).toBe(false);

    // Rejects updates while tab is loading or with invalid message payloads.
    tabs.set(1, {
      windowId: 10,
      url: "https://example.test/page",
      status: "loading",
    });
    expect(
      await controller.updateCount(
        makeScope({ tabId: 1, documentId: "deadbeef-0002", generation: GEN_B }),
        5,
        false,
      ),
    ).toBe(false);

    expect(
      await controller.handleMessage({
        type: QUICK_BADGE_MESSAGE,
        scope: makeScope({ documentId: "not-hex-id" }),
        count: 5,
        scanning: false,
      }),
    ).toBe(false);

    expect(
      await controller.handleMessage({
        type: QUICK_BADGE_MESSAGE,
        scope: makeScope(),
        count: -5,
        scanning: false,
      }),
    ).toBe(false);
    expect(
      await controller.handleMessage({
        type: QUICK_BADGE_MESSAGE,
        scope: makeScope({ origin: "https://evil.test" }),
        count: 5,
        scanning: false,
      }),
    ).toBe(false);
  });

  it("restores valid persisted tab counts across service worker restart and purges stale entries", async () => {
    const controller = createQuickActionBadgeController();
    storage.set(detectionKey(1), "https://example.test");
    expect(await controller.updateCount(makeScope(), 250, false)).toBe(true);

    // Orphaned badge for removed/navigated tab 99.
    storage.set(badgeKey(99), {
      origin: "https://stale.test",
      documentId: "deadbeef-9999",
      generation: GEN_B,
      count: 42,
      scanning: false,
    });

    setBadgeText.mockClear();
    setTitle.mockClear();
    const restarted = createQuickActionBadgeController();
    await restarted.hydrate();

    expect(setBadgeText).toHaveBeenCalledWith({ tabId: 1, text: "250" });
    expect(setTitle).toHaveBeenCalledWith({
      tabId: 1,
      title: "FrilLens — 250 assets",
    });
    expect(storage.has(badgeKey(99))).toBe(false);
  });

  it("never throws when Chrome action APIs fail", async () => {
    setBadgeText.mockRejectedValue(new Error("tab gone"));
    setTitle.mockRejectedValue(new Error("tab gone"));
    const controller = createQuickActionBadgeController();
    storage.set(detectionKey(1), "https://example.test");
    await expect(controller.updateCount(makeScope(), 5, false)).resolves.toBe(
      true,
    );
  });
});

describe("badge publisher coalescing and deduplication", () => {
  it("coalesces rapid updates, skips identical snapshots, and re-publishes after reset", async () => {
    const send = vi.fn(async () => true);
    const publisher = createBadgePublisher(send);
    const scope = makeScope();

    // Coalesce rapid burst in one tick.
    publisher.publish(scope, 10, true);
    publisher.publish(scope, 40, true);
    publisher.publish(scope, 108, false);
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith({
      type: QUICK_BADGE_MESSAGE,
      scope,
      count: 108,
      scanning: false,
    });

    // Verification status changes with same count/scanning send zero messages.
    publisher.publish(scope, 108, false);
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);

    // Manual refresh reset allows re-publishing authoritative snapshot.
    publisher.reset();
    publisher.publish(scope, 108, false);
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);

    // Disposal cancels pending microtask.
    publisher.publish(scope, 109, false);
    publisher.dispose();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
  });
});
