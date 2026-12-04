import { afterEach, describe, expect, it, vi } from "vitest";

describe("quick detection toolbar icon", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("reuses local grayscale pixels and sets per-tab color without altering alpha", async () => {
    const setIcon = vi.fn(async (_options: unknown) => {});
    const bitmap = { close: vi.fn() };
    const decode = vi.fn(async () => bitmap);
    const load = vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(),
    }));
    vi.stubGlobal("chrome", {
      action: { setIcon },
      runtime: { getURL: (path: string) => `chrome-extension://test${path}` },
    });
    vi.stubGlobal("fetch", load);
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return {
            drawImage() {},
            getImageData() {
              return { data: new Uint8ClampedArray([255, 0, 0, 127]) };
            },
          };
        }
      },
    );
    const { setQuickActionIcon } = await import(
      "../lib/runtime/quick-action-icon"
    );
    await setQuickActionIcon();
    await setQuickActionIcon(7, true);
    await setQuickActionIcon(7, false);
    expect(load).toHaveBeenCalledTimes(2);
    expect(bitmap.close).toHaveBeenCalledTimes(2);
    expect(setIcon).toHaveBeenNthCalledWith(1, {
      imageData: {
        16: { data: new Uint8ClampedArray([76, 76, 76, 127]) },
        32: { data: new Uint8ClampedArray([76, 76, 76, 127]) },
      },
    });
    expect(setIcon).toHaveBeenNthCalledWith(2, {
      tabId: 7,
      path: { 16: "/icon/icon-16.png", 32: "/icon/icon-32.png" },
    });
    expect(setIcon).toHaveBeenNthCalledWith(3, {
      tabId: 7,
      imageData: {
        16: { data: new Uint8ClampedArray([76, 76, 76, 127]) },
        32: { data: new Uint8ClampedArray([76, 76, 76, 127]) },
      },
    });
  });
});
