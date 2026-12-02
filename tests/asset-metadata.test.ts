import { describe, expect, it } from "vitest";
import { parseDomImage } from "../lib/assets/dom";
import {
  displayAssetSize,
  formatAssetBytes,
  selectedAssetBytes,
} from "../lib/assets/metadata";
import type { Asset } from "../types/asset";

const asset: Asset = {
  id: 1,
  name: "a.png",
  category: "image",
  format: "png",
  size: null,
  sources: ["dom"],
};

describe("asset metadata", () => {
  it("uses byte units and keeps unknown sizes explicit", () => {
    expect(formatAssetBytes(120)).toBe("120 B");
    expect(formatAssetBytes(1024)).toBe("1 KiB");
    expect(formatAssetBytes(1024 * 1024)).toBe("1 MiB");
    expect(selectedAssetBytes([asset])).toBe("?");
    expect(selectedAssetBytes([{ ...asset, size: 120 }, asset])).toBe(
      "120 B + ?",
    );
    expect(selectedAssetBytes([{ ...asset, size: 120 }])).toBe("120 B");
    expect(displayAssetSize({ ...asset, observedSize: 1024 })).toBe(1024);
    expect(displayAssetSize({ ...asset, size: 120, observedSize: 1024 })).toBe(
      120,
    );
  });

  it("accepts only bounded positive resource timing sizes", () => {
    const observed = { url: "https://site.test/a.png", source: "dom" };
    expect(
      parseDomImage({ ...observed, observedSize: 120 })?.observedSize,
    ).toBe(120);
    for (const observedSize of [0, -1, Infinity, 1.5, 2 ** 40, "120"]) {
      expect(
        parseDomImage({ ...observed, observedSize })?.observedSize,
      ).toBeUndefined();
    }
  });
});
