import { describe, expect, it } from "vitest";
import { parseDomImage } from "../lib/assets/dom";
import {
  aspectRatio,
  displayAssetSize,
  formatAssetBytes,
  googleImageSearchUrl,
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

describe("asset detail metadata", () => {
  it("reduces pixel dimensions to an exact aspect ratio", () => {
    expect(aspectRatio(632, 497)).toBe("632:497");
    expect(aspectRatio(1920, 1080)).toBe("16:9");
    expect(aspectRatio(36, 36)).toBe("1:1");
    expect(aspectRatio(0, 36)).toBeNull();
  });

  it("encodes only the filename for Google Images search", () => {
    const url = new URL(googleImageSearchUrl("hero & mockup.webp"));
    expect(url.origin).toBe("https://www.google.com");
    expect(url.searchParams.get("tbm")).toBe("isch");
    expect(url.searchParams.get("q")).toBe("hero & mockup.webp");
  });
});
