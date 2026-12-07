import { describe, expect, it } from "vitest";
import {
  type AssetFilter,
  availableAssetFilters,
  matchesAssetFilter,
  visibleAssetFilters,
} from "../lib/assets/asset-filter";
import type { Asset } from "../types/asset";

const image: Asset = {
  id: 1,
  name: "image.png",
  format: "png",
  category: "image",
  size: 6,
  sources: ["dom"],
};

describe("asset category filters", () => {
  it("keeps All available when no assets are present", () => {
    expect(availableAssetFilters([], true)).toEqual(new Set(["all"]));
  });

  it("enables only categories with observed assets, including textures", () => {
    const texture: Asset = {
      ...image,
      id: 2,
      format: "hdr",
      category: "image",
    };
    const font: Asset = {
      ...image,
      id: 3,
      format: "woff2",
      category: "font",
    };
    expect(availableAssetFilters([image, texture, font], true)).toEqual(
      new Set(["all", "image", "texture", "font"]),
    );
    expect(matchesAssetFilter(texture, "texture")).toBe(true);
    expect(matchesAssetFilter(image, "texture")).toBe(false);
  });

  it("keeps model-referenced images in both filters without duplicate IDs", () => {
    const texture: Asset = {
      ...image,
      textureUsage: [
        {
          modelAssetId: 4,
          modelName: "scene.glb",
          imageIndex: 0,
          materialIndex: 0,
          materialName: "Plastic",
          role: "Base Color",
          expectedColorSpace: "srgb",
        },
      ],
    };
    expect(matchesAssetFilter(texture, "texture")).toBe(true);
    expect(matchesAssetFilter(texture, "image")).toBe(true);
    expect(
      matchesAssetFilter({ ...image, name: "normal.png" }, "texture"),
    ).toBe(false);
    expect([texture].filter((item) => matchesAssetFilter(item, "all"))).toEqual(
      [texture],
    );
  });

  it("uses the same Safe policy as the displayed asset list", () => {
    const unsafe: Asset = {
      ...image,
      category: "vector",
      format: "svg",
      diagnostic: {
        stage: "security_validation",
        status: "export_restricted",
        reason: "signature_mismatch",
      },
    };
    expect(availableAssetFilters([unsafe], true)).toEqual(new Set(["all"]));
    expect(availableAssetFilters([unsafe], false)).toEqual(
      new Set(["all", "vector"]),
    );
    expect(availableAssetFilters([image], true).has("image")).toBe(true);
  });
});

describe("compact filter visibility", () => {
  const filters: { key: AssetFilter }[] = [
    { key: "all" },
    { key: "image" },
    { key: "video" },
    { key: "texture" },
    { key: "materials" },
  ];
  it("hides only empty categories and preserves the existing order", () => {
    const available = new Set<AssetFilter>(["all", "image", "materials"]);
    expect(visibleAssetFilters(filters, available, false)).toEqual([
      { key: "all" },
      { key: "image" },
      { key: "materials" },
    ]);
    expect(visibleAssetFilters(filters, available, true)).toEqual(filters);
  });

  it("keeps all categories when all have results", () => {
    const available = new Set(filters.map(({ key }) => key));
    expect(visibleAssetFilters(filters, available, false)).toEqual(filters);
  });
});
