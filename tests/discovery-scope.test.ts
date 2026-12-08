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
    for (const value of [1, 4, 5, 8, 9, 12, 13])
      expect(validDiscoveryMask(value)).toBe(true);
    for (const value of [2, 3, 6, 7, 10, 11, 14, 15])
      expect(validDiscoveryMask(value)).toBe(false);
  });

  it("keeps shared groups explicit and distinguishes specialized textures", () => {
    expect(discoveryFlags(5)).toEqual({
      images: true,
      media: false,
      models: true,
      fonts: false,
    });
    expect(
      allowsDiscoveryClassification(13, { category: "video", format: "mp4" }),
    ).toBe(false);
    expect(
      allowsDiscoveryClassification(4, { category: "image", format: "png" }),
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
