import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_DISCOVERY_GROUPS,
  DISCOVERY_PREFERENCE_KEY,
  discoveryFlags,
  discoveryScopeKey,
} from "../lib/assets/discovery-scope";
import {
  createQuickDetectionController,
  detectionKey,
  detectionOrigin,
} from "../lib/assets/quick-detection";

describe("tab-scoped detection intent", () => {
  const storage = new Map<string, unknown>();
  const tabs = new Map<
    number,
    {
      url?: string;
      pendingUrl?: string;
      active: boolean;
      status?: "loading" | "complete";
    }
  >();
  const inject = vi.fn(async () => [{ result: true }]);

  beforeEach(() => {
    storage.clear();
    tabs.clear();
    tabs.set(1, { url: "https://example.test/first", active: true });
    tabs.set(2, { url: "https://other.test/", active: true });
    inject.mockReset();
    inject.mockResolvedValue([{ result: true }]);
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async (id: number) => tabs.get(id)),
      },
      storage: {
        session: {
          get: vi.fn(async (key: string | null) =>
            key === null
              ? Object.fromEntries(storage)
              : { [key]: storage.get(key) },
          ),
          set: vi.fn(async (values: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(values)) {
              storage.set(key, value);
            }
          }),
          remove: vi.fn(async (key: string) => {
            storage.delete(key);
          }),
        },
      },
      scripting: { executeScript: inject },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preserves selected discovery groups across controller restart and clears them on OFF", async () => {
    const controller = createQuickDetectionController();
    expect(await controller.request(1, "start", undefined, 4)).toBe(true);
    expect(storage.get(discoveryScopeKey(1))).toBe(4);
    expect(await createQuickDetectionController().request(1, "status")).toBe(
      true,
    );
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({
        args: [
          "start",
          "https://example.test",
          { images: false, media: false, models: true, fonts: false },
        ],
      }),
    );
    await controller.request(1, "stop");
    expect(storage.has(discoveryScopeKey(1))).toBe(false);
    expect(await controller.request(1, "start", undefined, 0)).toBe(false);
  });

  it("uses every public discovery group on the next ON despite a legacy preference", async () => {
    const controller = createQuickDetectionController();
    storage.set(DISCOVERY_PREFERENCE_KEY, 1);
    expect(await controller.request(1, "status")).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    expect(await controller.request(1, "start")).toBe(true);
    expect(storage.get(discoveryScopeKey(1))).toBe(ALL_DISCOVERY_GROUPS);
    expect(storage.has(DISCOVERY_PREFERENCE_KEY)).toBe(false);
    expect(discoveryFlags(ALL_DISCOVERY_GROUPS)).toEqual({
      images: true,
      media: false,
      models: true,
      fonts: true,
    });
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: ["start", "https://example.test"] }),
    );
    await controller.request(1, "stop");
    expect(storage.has(discoveryScopeKey(1))).toBe(false);
  });

  it("does not widen an active legacy session until the user stops and starts", async () => {
    const controller = createQuickDetectionController();
    storage.set(detectionKey(1), "https://example.test");
    storage.set(discoveryScopeKey(1), 4);
    expect(await controller.request(1, "status")).toBe(true);
    expect(storage.get(discoveryScopeKey(1))).toBe(4);
    await controller.request(1, "stop");
    expect(await controller.request(1, "start")).toBe(true);
    expect(storage.get(discoveryScopeKey(1))).toBe(ALL_DISCOVERY_GROUPS);
  });

  it("reports committed detection state per tab without changing other tabs", async () => {
    const icon = vi.fn(async (_id: number, _enabled: boolean) => {});
    const controller = createQuickDetectionController(icon);
    expect(await controller.request(1, "start")).toBe(true);
    expect(await controller.request(2, "status")).toBe(false);
    expect(await controller.request(1, "stop")).toBe(false);
    expect(icon.mock.calls).toEqual([
      [1, true],
      [2, false],
      [1, false],
    ]);
    await controller.request(1, "start");
    tabs.set(1, { url: "https://other.test/", active: true });
    await controller.updated(1, { url: "https://other.test/" });
    expect(icon).toHaveBeenLastCalledWith(1, false);
    expect(storage.has(detectionKey(1))).toBe(false);
  });

  it("keeps detection working when updating the icon fails", async () => {
    const icon = vi.fn(async () => {
      throw new Error("icon unavailable");
    });
    const controller = createQuickDetectionController(icon);
    expect(await controller.request(1, "start")).toBe(true);
    expect(await controller.request(1, "stop")).toBe(false);
    expect(storage.has(detectionKey(1))).toBe(false);
  });

  it("validates origins without retaining paths or query strings", () => {
    expect(detectionOrigin("https://example.test/a?private=1")).toBe(
      "https://example.test",
    );
    expect(detectionOrigin("chrome://settings")).toBeNull();
    expect(detectionOrigin("https://user:secret@example.test/")).toBeNull();
  });

  it("restores ON after controller restart without enabling another tab", async () => {
    const controller = createQuickDetectionController();
    expect(await controller.request(1, "start")).toBe(true);
    expect(storage.get(detectionKey(1))).toBe("https://example.test");
    const restarted = createQuickDetectionController();
    expect(await restarted.request(1, "status")).toBe(true);
    expect(await restarted.request(2, "status")).toBe(false);
    expect(inject).toHaveBeenCalledTimes(2);
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: { tabId: 1 },
        world: "ISOLATED",
        args: ["start", "https://example.test"],
      }),
    );
  });

  it("restarts on same-origin completion but clears on cross-origin navigation", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    tabs.set(1, { url: "https://example.test/second", active: false });
    await controller.updated(1, { status: "complete" });
    expect(inject).toHaveBeenCalledTimes(2);
    tabs.set(1, { url: "https://other.test/", active: false });
    await controller.updated(1, { status: "complete" });
    expect(storage.has(detectionKey(1))).toBe(false);
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: ["stop", "https://example.test"] }),
    );
    expect(await controller.request(1, "status")).toBe(false);
    expect(inject).toHaveBeenCalledTimes(3);
  });

  it("preserves same-origin intent during overlapping navigation and status requests", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start", undefined, 4);
    tabs.set(1, {
      url: "https://example.test/second",
      active: true,
      status: "loading",
    });
    expect(await controller.request(1, "status")).toBe(false);
    await controller.updated(1, { status: "complete" });
    expect(inject).toHaveBeenCalledTimes(1);
    expect(storage.get(detectionKey(1))).toBe("https://example.test");
    expect(storage.get(discoveryScopeKey(1))).toBe(4);
    tabs.set(1, {
      url: "https://example.test/third",
      active: true,
      status: "complete",
    });
    await controller.updated(1, { status: "complete" });
    expect(await controller.request(1, "status")).toBe(true);
    expect(storage.get(discoveryScopeKey(1))).toBe(4);
  });

  it("recovers when a document is replaced during observer injection", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    inject.mockImplementationOnce(async () => {
      tabs.set(1, {
        url: "https://example.test/second",
        active: true,
        status: "loading",
      });
      throw new Error("Frame was replaced");
    });
    expect(await controller.request(1, "status")).toBe(false);
    expect(storage.get(detectionKey(1))).toBe("https://example.test");
    tabs.set(1, {
      url: "https://example.test/second",
      active: true,
      status: "complete",
    });
    await controller.updated(1, { status: "complete" });
    expect(await controller.request(1, "status")).toBe(true);
  });

  it("retries a completed same-origin document replacement at most once", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    inject.mockImplementationOnce(async () => {
      tabs.set(1, {
        url: "https://example.test/second",
        active: true,
        status: "complete",
      });
      throw new Error("Frame was replaced");
    });
    inject.mockRejectedValueOnce(new Error("Cannot access contents"));
    expect(await controller.request(1, "status")).toBe(false);
    expect(inject).toHaveBeenCalledTimes(3);
    expect(storage.has(detectionKey(1))).toBe(false);
  });

  it("clears intent immediately for pending cross-origin navigation", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    tabs.set(1, {
      url: "https://example.test/first",
      pendingUrl: "https://other.test/",
      active: true,
      status: "loading",
    });
    expect(await controller.request(1, "status")).toBe(false);
    expect(storage.has(detectionKey(1))).toBe(false);
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: ["stop", "https://example.test"] }),
    );
  });

  it("does not defer permission revocation during navigation", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    tabs.set(1, {
      url: "https://example.test/second",
      active: true,
      status: "loading",
    });
    inject.mockRejectedValueOnce(new Error("Cannot access contents"));
    await controller.permissionsRemoved();
    expect(storage.has(detectionKey(1))).toBe(false);
  });

  it("serializes delayed ON and OFF and never leaves enabled intent", async () => {
    const controller = createQuickDetectionController();
    let finish: (() => void) | undefined;
    inject.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([{ result: true }]);
        }),
    );
    const start = controller.request(1, "start");
    const stop = controller.request(1, "stop");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish?.();
    expect(await start).toBe(true);
    expect(await stop).toBe(false);
    expect(storage.has(detectionKey(1))).toBe(false);
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: ["stop", "https://example.test"] }),
    );
  });

  it("rejects stale origin activation and rechecks after injection", async () => {
    const controller = createQuickDetectionController();
    expect(await controller.request(1, "start", "https://other.test")).toBe(
      false,
    );
    expect(inject).not.toHaveBeenCalled();
    inject.mockImplementationOnce(async () => {
      tabs.set(1, { url: "https://other.test/", active: true });
      return [{ result: true }];
    });
    expect(await controller.request(1, "start", "https://example.test")).toBe(
      false,
    );
    expect(storage.has(detectionKey(1))).toBe(false);
    expect(inject).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: ["stop", "https://example.test"] }),
    );
  });

  it("clears inaccessible intent after permission removal without an open view", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    tabs.set(1, { active: true });
    await controller.permissionsRemoved();
    expect(storage.has(detectionKey(1))).toBe(false);
    expect(storage.has(detectionKey(2))).toBe(false);
  });

  it("clears intent on a failed grant and tab removal", async () => {
    const controller = createQuickDetectionController();
    await controller.request(1, "start");
    inject.mockRejectedValueOnce(new Error("Cannot access contents"));
    await controller.updated(1, { status: "complete" });
    expect(storage.has(detectionKey(1))).toBe(false);
    await controller.request(2, "start");
    await controller.removed(2);
    expect(storage.has(detectionKey(2))).toBe(false);
  });
});
