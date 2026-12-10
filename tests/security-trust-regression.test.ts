import { describe, expect, it } from "vitest";
import { assetTrust } from "../lib/assets/asset-trust";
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
