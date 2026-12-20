import { describe, expect, it } from "vitest";
import {
  type AssetFilter,
  allowedAssetFilters,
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
  status: "ready",
  formatConfidence: "confirmed",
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
      advancedMetadata: {
        kind: "texture",
        width: 4,
        height: 4,
        coverage: "validated_payload",
      },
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
    const { advancedMetadata: _coverage, ...unchecked } = texture;
    expect(availableAssetFilters([unchecked], true)).toEqual(new Set(["all"]));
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

  it("offers Colors separately without matching binary assets", () => {
    const filters = availableAssetFilters(
      [image],
      true,
      false,
      false,
      13,
      true,
    );
    expect(filters.has("colors")).toBe(true);
    expect(allowedAssetFilters(8, true)).toEqual(
      new Set(["all", "font", "colors"]),
    );
    expect(matchesAssetFilter(image, "colors")).toBe(false);
    expect(availableAssetFilters([image], true).has("colors")).toBe(false);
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
    const pending: Asset = {
      ...image,
      category: "font",
      format: "woff2",
      status: "loading",
    };
    expect(availableAssetFilters([pending], true)).toEqual(new Set(["all"]));
    expect(availableAssetFilters([pending], false)).toEqual(
      new Set(["all", "font"]),
    );
  });
});

describe("discovery scope category controls", () => {
  it.each<[number, AssetFilter[]]>([
    [1, ["all", "image", "animation", "vector", "sequences"]],
    [4, ["all", "model", "texture", "materials"]],
    [8, ["all", "font"]],
    [
      5,
      [
        "all",
        "image",
        "animation",
        "vector",
        "sequences",
        "model",
        "texture",
        "materials",
      ],
    ],
    [9, ["all", "image", "animation", "vector", "sequences", "font"]],
    [12, ["all", "model", "texture", "materials", "font"]],
    [
      13,
      [
        "all",
        "image",
        "animation",
        "vector",
        "sequences",
        "model",
        "texture",
        "materials",
        "font",
      ],
    ],
  ])("restricts categories to mask %s", (mask, keys) => {
    expect(allowedAssetFilters(mask)).toEqual(new Set(keys));
  });

  it("excludes out-of-scope results and derived groups even when expanded", () => {
    const assets: Asset[] = [
      image,
      { ...image, id: 4, format: "hdr" },
      { ...image, id: 2, category: "model", format: "glb" },
      { ...image, id: 3, category: "font", format: "woff2" },
    ];
    const allowed = allowedAssetFilters(1);
    const available = availableAssetFilters(assets, true, false, true, 1);
    const controls = [...allowedAssetFilters(13)].map((key) => ({ key }));
    expect(available).toEqual(new Set(["all", "image"]));
    expect(visibleAssetFilters(controls, available, false, allowed)).toEqual([
      { key: "all" },
      { key: "image" },
    ]);
    expect(visibleAssetFilters(controls, available, true, allowed)).toEqual(
      controls.filter(({ key }) => allowed.has(key)),
    );
  });
});

describe("compact filter visibility", () => {
  const filters: { key: AssetFilter }[] = [
    { key: "all" },
    { key: "image" },
    { key: "vector" },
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
