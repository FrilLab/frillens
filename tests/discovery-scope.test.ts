import { describe, expect, it } from "vitest";
import {
  allowsDiscoveryClassification,
  discoveryFlags,
  validDiscoveryMask,
} from "../lib/assets/discovery-scope";

describe("selective discovery groups", () => {
  it("rejects empty and malformed scopes", () => {
    for (const value of [0, -1, 16, 1.5, "2", null, undefined, NaN])
      expect(validDiscoveryMask(value)).toBe(false);
    for (let value = 1; value <= 15; value++)
      expect(validDiscoveryMask(value)).toBe(true);
  });

  it("keeps shared groups explicit and distinguishes specialized textures", () => {
    expect(discoveryFlags(6)).toEqual({
      images: false,
      media: true,
      models: true,
      fonts: false,
    });
    expect(
      allowsDiscoveryClassification(2, { category: "video", format: "mp4" }),
    ).toBe(true);
    expect(
      allowsDiscoveryClassification(2, { category: "image", format: "png" }),
    ).toBe(false);
    expect(
      allowsDiscoveryClassification(4, { category: "image", format: "ktx2" }),
    ).toBe(true);
    expect(
      allowsDiscoveryClassification(1, { category: "image", format: "ktx2" }),
    ).toBe(false);
    expect(
      allowsDiscoveryClassification(8, { category: "font", format: "woff2" }),
    ).toBe(true);
  });
});
