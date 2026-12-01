import { describe, expect, it, vi } from "vitest";
import { batchSelection, buildBatchZip } from "../lib/assets/batch";
import { MAX_BATCH_FILES } from "../lib/assets/zip";
import type { Asset } from "../types/asset";

const asset = (id: number): Asset => ({
  id,
  name: `image-${id}.gif`,
  format: "gif",
  category: "animation",
  size: 6,
  sources: ["network"],
});

describe("batch selection", () => {
  it("tracks empty, partial and complete selection", () => {
    expect(batchSelection([1, 2], [])).toEqual({
      ids: [1, 2],
      all: false,
      partial: false,
    });
    expect(batchSelection([1, 2], [1]).partial).toBe(true);
    expect(batchSelection([1, 2], [1, 2]).all).toBe(true);
    expect(batchSelection([], []).all).toBe(false);
  });

  it("deduplicates and respects the file limit", () => {
    const visible = Array.from({ length: 30 }, (_, i) => i + 1);
    const result = batchSelection([1, ...visible], []);
    expect(result.ids).toHaveLength(MAX_BATCH_FILES);
    expect(new Set(result.ids).size).toBe(MAX_BATCH_FILES);
    expect(batchSelection(visible, result.ids).all).toBe(true);
  });
});

describe("one-step ZIP construction", () => {
  const validate = async () => {};

  it("preserves successful entries and reports failed reads", async () => {
    const result = await buildBatchZip(
      [asset(1), asset(2)],
      async (item) => {
        if (item.id === 2) throw new Error("unavailable");
        return new Blob(["GIF89a"], { type: "image/gif" });
      },
      () => true,
      validate,
    );
    expect(result).toMatchObject({ count: 1, failed: 1 });
    expect(result?.zip?.type).toBe("application/zip");
    const bytes = await result?.zip?.arrayBuffer();
    expect(new TextDecoder().decode(bytes)).toContain("1-image-1.gif");
  });

  it("does not produce a ZIP when all reads fail", async () => {
    const result = await buildBatchZip(
      [asset(1)],
      async () => {
        throw new Error("unavailable");
      },
      () => true,
      validate,
    );
    expect(result).toEqual({ zip: null, count: 0, failed: 1 });
  });

  it("discards pending reads when selection or view is reset", async () => {
    let active = true;
    const read = vi.fn(async () => {
      active = false;
      return new Blob(["GIF89a"], { type: "image/gif" });
    });
    expect(
      await buildBatchZip([asset(1), asset(2)], read, () => active, validate),
    ).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
