import { describe, expect, it } from "vitest";
import { automaticAdvancedStrategy } from "../lib/assets/advanced-verification";
import { assetTrust } from "../lib/assets/asset-trust";
import { MAX_MODEL_BYTES } from "../lib/assets/resource";
import type { Asset } from "../types/asset";

const model: Asset = {
  id: 1,
  name: "lamp.glb",
  format: "glb",
  category: "model",
  size: null,
  sources: ["network"],
  readable: true,
};

describe("independent advanced verification admission", () => {
  it("admits unknown and existing complete-buffer sizes without a card", () => {
    expect(automaticAdvancedStrategy(model, true)).toBe("complete");
    expect(
      automaticAdvancedStrategy(
        { ...model, observedSize: 7.5 * 1024 * 1024 },
        true,
      ),
    ).toBe("complete");
    expect(
      automaticAdvancedStrategy({ ...model, size: MAX_MODEL_BYTES }, true),
    ).toBe("complete");
    for (const format of ["hdr", "ktx2", "gltf"] as const) {
      expect(automaticAdvancedStrategy({ ...model, format }, false)).toBe(
        "complete",
      );
    }
  });

  it("uses the existing bounded stream only for observed large GLBs", () => {
    const large = { ...model, observedSize: 41 * 1024 * 1024 };
    expect(automaticAdvancedStrategy(large, true)).toBe("stream");
    expect(automaticAdvancedStrategy(large, false)).toBeNull();
    expect(
      automaticAdvancedStrategy({ ...large, format: "ktx2" }, false),
    ).toBeNull();
  });

  it("never retries known denied or already running candidates", () => {
    for (const asset of [
      { ...model, readable: false },
      { ...model, status: "loading" as const },
      { ...model, advancedThumbnailStatus: "checking" as const },
      { ...model, originalDownloadState: "restricted" as const },
      { ...model, validationStage: "invalid" as const },
      { ...model, size: 0 },
    ]) {
      expect(automaticAdvancedStrategy(asset, true)).toBeNull();
    }
    expect(assetTrust(model)).toBe("unverified");
  });
});
