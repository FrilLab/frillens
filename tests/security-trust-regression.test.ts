import { describe, expect, it } from "vitest";
import { availableAssetFilters } from "../lib/assets/asset-filter";
import { assetTrust, canShowAssetInSafeMode } from "../lib/assets/asset-trust";
import { assetAllowedInMode, pruneAssetSelection } from "../lib/assets/batch";
import type { Asset } from "../types/asset";

const model: Asset = {
  id: 1,
  name: "scene.glb",
  category: "model",
  format: "glb",
  size: 100,
  sources: ["dom"],
  status: "ready",
  formatConfidence: "confirmed",
  advancedMetadata: {
    kind: "model",
    coverage: "structural",
    meshes: 1,
    triangles: 1,
  },
};

describe("consistent asset trust", () => {
  it("does not promote structural models, including cached local models", () => {
    expect(assetTrust(model)).toBe("unverified");
    expect(
      assetTrust({ ...model, originalDownloadState: "unverified_allowed" }),
    ).toBe("unverified");
  });

  it("includes admitted structural models in Safe counts while keeping export selection verified-only", () => {
    const admitted: Asset = {
      ...model,
      advancedMetadata: {
        kind: "model",
        coverage: "structural",
        meshes: 1,
        triangles: 1,
        previewAdmitted: true,
      },
    };
    const verified: Asset = {
      ...model,
      id: 2,
      format: "png",
      category: "image",
    };
    delete verified.advancedMetadata;
    expect(assetTrust(admitted)).toBe("unverified");
    expect(canShowAssetInSafeMode(admitted)).toBe(true);
    expect(
      availableAssetFilters([verified, admitted], true, false, false).has(
        "model",
      ),
    ).toBe(true);
    expect(assetAllowedInMode(admitted, true)).toBe(false);
    expect(pruneAssetSelection([verified, admitted], [1, 2], true)).toEqual([
      2,
    ]);
    expect(assetAllowedInMode(admitted, false)).toBe(true);
    for (const unavailable of [
      model,
      { ...admitted, validationStage: "header_inspected" } as const,
      { ...admitted, validationStage: "invalid" } as const,
      { ...admitted, formatConfidence: "inferred" } as const,
      { ...admitted, originalDownloadState: "restricted" } as const,
    ]) {
      expect(canShowAssetInSafeMode(unavailable)).toBe(false);
      expect(
        availableAssetFilters([unavailable], true, false, false).has("model"),
      ).toBe(false);
    }
  });

  it("keeps validated texture payloads verified", () => {
    expect(
      assetTrust({
        ...model,
        name: "texture.hdr",
        category: "image",
        format: "hdr",
        validationStage: "payload_validated",
        advancedMetadata: {
          kind: "texture",
          width: 16,
          height: 16,
          coverage: "validated_payload",
        },
      }),
    ).toBe("verified");
  });

  it("does not promote invalid or header-only data with a confirmed format", () => {
    expect(assetTrust({ ...model, validationStage: "invalid" })).toBe("unsafe");
    expect(assetTrust({ ...model, validationStage: "header_inspected" })).toBe(
      "unverified",
    );
  });
});
