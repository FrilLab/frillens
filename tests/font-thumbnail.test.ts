import { describe, expect, it, vi } from "vitest";
import {
  canAutoPreviewFont,
  canAutoVerifyFont,
  createFontThumbnailQueue,
  fontThumbnailSample,
} from "../lib/assets/font-thumbnail";
import { thumbnailKey } from "../lib/assets/thumbnail-policy";
import type { Asset } from "../types/asset";

const asset: Asset = {
  id: 1,
  category: "font",
  format: "woff2",
  name: "sample.woff2",
  size: null,
  observedSize: 8192,
  sources: ["dom"],
  readable: true,
};

describe("font thumbnail admission", () => {
  it("admits eligible known-size fonts without an arbitrary 5 MiB gate", () => {
    expect(canAutoPreviewFont(asset)).toBe(true);
    expect(canAutoPreviewFont({ ...asset, size: 6 * 1024 * 1024 })).toBe(true);
    expect(canAutoPreviewFont({ ...asset, observedSize: 0 })).toBe(false);
    expect(canAutoPreviewFont({ ...asset, readable: false })).toBe(false);
    expect(canAutoPreviewFont({ ...asset, status: "source_unavailable" })).toBe(
      false,
    );
    expect(canAutoPreviewFont({ ...asset, category: "image" })).toBe(false);
  });

  it("admits larger CJK/variable fonts when readable and safe", () => {
    const larger = {
      ...asset,
      observedSize: 2 * 1024 * 1024,
    };
    expect(canAutoVerifyFont(larger)).toBe(true);
    expect(canAutoPreviewFont(larger)).toBe(true);
    expect(canAutoVerifyFont({ ...larger, size: 6 * 1024 * 1024 })).toBe(true);
    expect(canAutoVerifyFont({ ...larger, size: 0 })).toBe(false);
  });

  it("permits unknown size only for bounded observed page reads", () => {
    const { observedSize: _size, ...unknown } = asset;
    expect(canAutoVerifyFont(unknown)).toBe(false);
    expect(canAutoVerifyFont(unknown, true)).toBe(true);
    expect(canAutoVerifyFont({ ...unknown, sources: ["network"] }, true)).toBe(
      false,
    );
    expect(canAutoVerifyFont({ ...unknown, readable: false }, true)).toBe(
      false,
    );
    expect(canAutoPreviewFont(unknown)).toBe(false);
  });

  it("admits a bounded observed extensionless font for verification", () => {
    const pending: Asset = { ...asset, format: "unknown" };
    expect(canAutoVerifyFont(pending, true)).toBe(true);
    expect(canAutoVerifyFont({ ...pending, sources: ["network"] }, true)).toBe(
      false,
    );
    expect(canAutoVerifyFont({ ...pending, readable: false }, true)).toBe(
      false,
    );
  });

  it("preserves the font thumbnail key during format confirmation", () => {
    expect(thumbnailKey({ ...asset, format: "unknown" })).toBe(
      thumbnailKey(asset),
    );
    expect(thumbnailKey({ ...asset, revision: 1 })).not.toBe(
      thumbnailKey(asset),
    );
  });

  it("uses actual cmap coverage instead of system fallback glyphs", () => {
    expect(fontThumbnailSample("AZaz09")).toBe("Aa");
    expect(fontThumbnailSample("A0")).toBe("A0");
    expect(fontThumbnailSample("あア漢한글")).toBe("あア漢한");
    expect(fontThumbnailSample("\uE000\uE002\uE003\uE004\uE005")).toBe(
      "\uE000\uE002\uE003\uE004",
    );
    expect(fontThumbnailSample("中文字体")).toBe("中文字体");
    expect(fontThumbnailSample("")).toBe("");
  });
});

describe("font thumbnail queue", () => {
  it("serializes jobs and removes cancelled pending work", async () => {
    const queue = createFontThumbnailQueue();
    let finish: (() => void) | undefined;
    const first = vi.fn(
      (_signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const second = vi.fn(async () => {});
    const third = vi.fn(async () => {});
    const cancelFirst = queue.enqueue(first);
    const cancelSecond = queue.enqueue(second);
    queue.enqueue(third);
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
    cancelFirst();
    cancelSecond();
    expect(first.mock.calls[0]?.[0].aborted).toBe(true);
    expect(third).not.toHaveBeenCalled();
    finish?.();
    await vi.waitFor(() => expect(third).toHaveBeenCalledOnce());
    expect(second).not.toHaveBeenCalled();
  });
});
