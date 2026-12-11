import { describe, expect, it, vi } from "vitest";
import {
  assetAllowedInMode,
  batchSelection,
  buildBatchZip,
  exportReviewedBatch,
  orderBatchAssets,
  pruneAssetSelection,
  reviewBatch,
} from "../lib/assets/batch";
import { SvgStageError } from "../lib/assets/svg/types";
import { MAX_BATCH_BYTES } from "../lib/assets/zip";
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
  it("shows and selects only verified assets in Safe mode", () => {
    const verified: Asset = {
      ...asset(1),
      status: "ready",
      formatConfidence: "confirmed",
    };
    const unchecked = asset(2);
    const unsafe: Asset = {
      ...asset(3),
      diagnostic: {
        stage: "security_validation",
        status: "export_restricted",
        reason: "signature_mismatch",
      },
    };
    const verifying: Asset = { ...asset(4), status: "loading" };
    const structural: Asset = {
      ...verified,
      id: 5,
      validationStage: "container_validated",
    };
    const all = [verified, unchecked, unsafe, verifying, structural];
    const visible = all.filter((item) => assetAllowedInMode(item, true));
    expect(visible.map((item) => item.id)).toEqual([1]);
    expect(
      batchSelection(
        visible.map((item) => item.id),
        [],
      ).ids,
    ).toEqual([1]);
    const selected = pruneAssetSelection(all, [1, 2, 3, 4, 5], true);
    expect(selected).toEqual([1]);
    expect(pruneAssetSelection(all, selected, false)).toBe(selected);
    expect(all.filter((item) => assetAllowedInMode(item, false))).toHaveLength(
      5,
    );
    expect(pruneAssetSelection([unsafe], [3], true)).toEqual([]);
    expect(
      assetAllowedInMode(
        { ...unchecked, status: "ready", formatConfidence: "confirmed" },
        true,
      ),
    ).toBe(true);
  });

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

  it("deduplicates without a 20-file selection limit", () => {
    const visible = Array.from({ length: 30 }, (_, i) => i + 1);
    const result = batchSelection([1, ...visible], []);
    expect(result.ids).toHaveLength(30);
    expect(new Set(result.ids).size).toBe(30);
    expect(batchSelection(visible, result.ids).all).toBe(true);
  });
});

describe("batch progress", () => {
  it("moves submitted assets to the end in discovery order", () => {
    expect(
      orderBatchAssets([asset(1), asset(2), asset(3)], new Set([2])).map(
        (item) => item.id,
      ),
    ).toEqual([1, 3, 2]);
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
    expect(new TextDecoder().decode(bytes)).toContain("image-1.gif");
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

describe("download review", () => {
  it("does not promote a structurally inspected model to verified", async () => {
    const model: Asset = {
      ...asset(1),
      category: "model",
      format: "glb",
      name: "model.glb",
    };
    const prepare = async () => ({
      blob: new Blob(["glTF"], { type: "model/gltf-binary" }),
      filename: model.name,
    });
    const reviewed = await reviewBatch(
      [model],
      async () => new Blob(),
      () => true,
      undefined,
      undefined,
      prepare,
    );
    expect(reviewed?.[0]?.trust).toBe("unverified");
    expect(reviewed?.[0]?.native).toBeUndefined();
    const savePart = vi.fn(async () => {});
    const options = {
      reviewed: reviewed ?? [],
      read: async () => new Blob(),
      active: () => true,
      savePart,
      onAccepted: () => {},
      prepare,
    };
    const verified = await exportReviewedBatch({
      ...options,
      verifiedOnly: true,
    });
    expect(verified?.accepted).toEqual([]);
    expect(savePart).not.toHaveBeenCalled();
    const safe = await exportReviewedBatch({
      ...options,
      verifiedOnly: false,
      safeMode: true,
    });
    expect(safe?.accepted).toEqual([]);
    expect(savePart).not.toHaveBeenCalled();
    const all = await exportReviewedBatch({
      ...options,
      verifiedOnly: false,
    });
    expect(all?.accepted).toEqual([model.id]);
    expect(savePart).toHaveBeenCalledOnce();
  });

  it.each([
    "permission_revoked",
    "origin_not_allowed",
    "document_changed",
    "redirect_requires_observed_destination",
    "http_status_403",
  ])(
    "never offers a native download after acquisition denial: %s",
    async (reason) => {
      const items = await reviewBatch(
        [asset(1)],
        async () => new Blob(),
        () => true,
        undefined,
        () => true,
        async () => {
          throw new SvgStageError(
            "unavailable",
            "network_acquisition",
            "source_unavailable",
            reason,
          );
        },
      );
      expect(items?.[0]?.native).toBeUndefined();
      expect(items?.[0]?.failure?.reason).toBe(reason);
    },
  );

  it("distinguishes session exhaustion from payload safety limits in batch review", async () => {
    const items = await reviewBatch(
      [asset(1), asset(2)],
      async () => new Blob(),
      () => true,
      undefined,
      () => true,
      async (item) => {
        throw new SvgStageError(
          "oversize",
          "decoding",
          "size_limit_exceeded",
          item.id === 1
            ? "session_budget_exceeded"
            : "raster_dimensions_exceeded",
        );
      },
    );
    expect(items?.[0]?.trust).toBe("unverified");
    expect(items?.[0]?.native).toBe(true);
    expect(items?.[1]?.native).toBeUndefined();
    expect(items?.[1]?.failure?.reason).toBe("raster_dimensions_exceeded");
    const downloadOriginal = vi.fn(async () => 99);
    const savePart = vi.fn(async () => {});
    await exportReviewedBatch({
      reviewed: items ?? [],
      verifiedOnly: true,
      read: async () => new Blob(),
      active: () => true,
      downloadOriginal,
      savePart,
      onAccepted: () => {},
    });
    expect(downloadOriginal).not.toHaveBeenCalled();
    expect(savePart).not.toHaveBeenCalled();
  });

  it("reviews the actual export and excludes unverified files from verified-only ZIPs", async () => {
    const prepare = vi.fn(async (item: Asset) => {
      if (item.id === 2) throw new Error("unavailable");
      return {
        blob: new Blob(["GIF89a"], { type: "image/gif" }),
        filename: item.name,
      };
    });
    const items = await reviewBatch(
      [asset(1), asset(2)],
      async () => new Blob(),
      () => true,
      undefined,
      () => true,
      prepare,
    );
    expect(items?.map((item) => item.trust)).toEqual([
      "verified",
      "unverified",
    ]);
    expect(items?.[1]?.native).toBe(true);
    expect(items?.every((item) => !item.entry)).toBe(true);
    const savePart = vi.fn(async (zip: Blob) => {
      const contents = new TextDecoder().decode(await zip.arrayBuffer());
      expect(contents).toContain("image-1.gif");
      expect(contents).not.toContain("image-2.gif");
    });
    const result = await exportReviewedBatch({
      reviewed: items ?? [],
      verifiedOnly: true,
      read: async () => new Blob(),
      active: () => true,
      savePart,
      onAccepted: () => {},
      prepare,
    });
    expect(result?.accepted).toEqual([1]);
    expect(savePart).toHaveBeenCalledTimes(1);
  });
});

describe("large downloads", () => {
  it("reviews more than twenty files without retaining their bytes", async () => {
    const selected = Array.from({ length: 45 }, (_, i) => asset(i + 1));
    const prepare = async (item: Asset) => ({
      blob: new Blob(["GIF89a"], { type: "image/gif" }),
      filename: item.name,
    });
    const items = await reviewBatch(
      selected,
      async () => new Blob(),
      () => true,
      undefined,
      undefined,
      prepare,
    );
    expect(items).toHaveLength(45);
    expect(items?.every((item) => !item.entry)).toBe(true);
    const savePart = vi.fn(async () => {});
    const result = await exportReviewedBatch({
      reviewed: items ?? [],
      verifiedOnly: false,
      read: async () => new Blob(),
      active: () => true,
      savePart,
      onAccepted: () => {},
      prepare,
    });
    expect(result?.accepted).toHaveLength(45);
    expect(result?.parts).toBe(1);
    expect(savePart).toHaveBeenCalledTimes(1);
  });

  it("splits ZIPs by actual bytes without dropping entries", async () => {
    const selected = [asset(1), asset(2), asset(3)];
    const prepare = async (item: Asset) => ({
      blob: new Blob([new Uint8Array(Math.floor(MAX_BATCH_BYTES / 2) + 1)]),
      filename: item.name,
    });
    const savePart = vi.fn(async () => {});
    const result = await exportReviewedBatch({
      reviewed: selected.map((item) => ({ asset: item, trust: "verified" })),
      verifiedOnly: false,
      read: async () => new Blob(),
      active: () => true,
      savePart,
      onAccepted: () => {},
      prepare,
    });
    expect(result?.accepted).toEqual([1, 2, 3]);
    expect(result?.parts).toBe(3);
    expect(savePart).toHaveBeenCalledTimes(3);
  });

  it("skips an asset whose verification changes after review", async () => {
    const savePart = vi.fn(async () => {});
    const result = await exportReviewedBatch({
      reviewed: [{ asset: asset(1), trust: "verified" }],
      verifiedOnly: true,
      read: async () => new Blob(),
      active: () => true,
      savePart,
      onAccepted: () => {},
      prepare: async () => ({
        blob: new Blob(["changed"]),
        filename: "changed.svg",
        mode: "sanitized",
      }),
    });
    expect(result?.accepted).toEqual([]);
    expect(result?.failures).toHaveLength(1);
    expect(savePart).not.toHaveBeenCalled();
  });
});
