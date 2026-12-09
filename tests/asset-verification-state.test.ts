import { describe, expect, it } from "vitest";
import {
  assetTrust,
  assetVerificationState,
} from "../lib/assets/asset-trust";
import type { Asset } from "../types/asset";

const image: Asset = {
  id: 1,
  name: "logo.png",
  format: "png",
  category: "image",
  size: null,
  sources: ["dom"],
};

describe("asset verification presentation", () => {
  it("distinguishes untouched and manually inspected candidates from failures", () => {
    for (const asset of [
      image,
      { ...image, declaredImage: { density: 2 } },
      { ...image, readable: false },
      { ...image, format: "unknown" as const },
    ]) {
      expect(assetVerificationState(asset)).toBe("pending");
      expect(assetTrust(asset)).toBe("unverified");
    }
    expect(
      assetVerificationState({ ...image, status: "source_unavailable" }),
    ).toBe("unverified");
    expect(
      assetVerificationState({ ...image, status: "size_limit_exceeded" }),
    ).toBe("unverified");
  });

  it("reports active verification without escalating trust", () => {
    expect(assetVerificationState({ ...image, status: "loading" })).toBe(
      "verifying",
    );
    expect(
      assetVerificationState({ ...image, advancedThumbnailStatus: "checking" }),
    ).toBe("verifying");
    expect(
      assetVerificationState({ ...image, validationStage: "checking" }),
    ).toBe("verifying");
    expect(assetTrust({ ...image, status: "loading" })).toBe("unverified");
  });

  it("preserves security verdicts and incomplete validation", () => {
    const verified: Asset = {
      ...image,
      status: "ready",
      formatConfidence: "confirmed",
    };
    expect(assetVerificationState(verified)).toBe("verified");
    expect(
      assetVerificationState({
        ...verified,
        diagnostic: {
          stage: "security_validation",
          status: "export_restricted",
          reason: "signature_mismatch",
        },
      }),
    ).toBe("unsafe");
    expect(
      assetVerificationState({
        ...image,
        status: "ready",
        validationStage: "container_validated",
        formatConfidence: "inferred",
      }),
    ).toBe("unverified");
    expect(
      assetVerificationState({
        ...image,
        advancedThumbnailStatus: "unavailable",
      }),
    ).toBe("unverified");
  });
});
