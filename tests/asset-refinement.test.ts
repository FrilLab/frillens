import { describe, expect, it } from "vitest";
import {
  DEFAULT_ASSET_REFINEMENT,
  hasAssetFilters,
  refineAssets,
  refinementFormats,
} from "../lib/assets/asset-refinement";
import type { Asset } from "../types/asset";

function asset(overrides: Partial<Asset>): Asset {
  return {
    id: 1,
    name: "image.png",
    format: "png",
    category: "image",
    size: 1024,
    dimensions: { width: 512, height: 512 },
    sources: ["dom"],
    ...overrides,
  };
}

const image = asset({
  id: 1,
  name: "image10.png",
  size: 200 * 1024,
  dimensions: { width: 1920, height: 1080 },
});
const smaller = asset({
  id: 2,
  name: "image2.png",
  size: 10 * 1024,
  dimensions: { width: 256, height: 256 },
});
const webp = asset({
  id: 3,
  name: "hero.webp",
  format: "webp",
  size: null,
  observedSize: 500 * 1024,
  dimensions: { width: 1080, height: 1920 },
});
const unknown: Asset = {
  id: 4,
  name: "unread.svg",
  format: "svg",
  category: "vector",
  size: null,
  sources: ["inline"],
};
const font: Asset = {
  id: 5,
  name: "font.woff2",
  format: "woff2",
  category: "font",
  size: null,
  sources: ["network"],
};

describe("asset metadata refinements", () => {
  const assets = [image, unknown, smaller, webp, font];

  it("preserves discovery order and does not mutate the source array", () => {
    expect(refineAssets(assets, DEFAULT_ASSET_REFINEMENT)).toEqual(assets);
    expect(refinementFormats(assets)).toEqual(["png", "svg", "webp", "woff2"]);
    expect(hasAssetFilters(DEFAULT_ASSET_REFINEMENT)).toBe(false);
    expect(
      hasAssetFilters({ ...DEFAULT_ASSET_REFINEMENT, sort: "size-desc" }),
    ).toBe(false);
    refineAssets(assets, { ...DEFAULT_ASSET_REFINEMENT, sort: "name-asc" });
    expect(assets.map(({ id }) => id)).toEqual([1, 4, 2, 3, 5]);
  });

  it("combines format, both-axis minimum resolution and file size", () => {
    expect(
      refineAssets(assets, {
        ...DEFAULT_ASSET_REFINEMENT,
        format: "png",
        resolution: "720",
        size: "100",
      }),
    ).toEqual([image]);
    expect(
      refineAssets(assets, {
        ...DEFAULT_ASSET_REFINEMENT,
        resolution: "1080",
        size: "100",
      }),
    ).toEqual([image, webp]);
    expect(
      refineAssets(assets, {
        ...DEFAULT_ASSET_REFINEMENT,
        resolution: "2160",
      }),
    ).toEqual([]);
  });

  it("can isolate missing metadata and never equates it with zero", () => {
    expect(
      refineAssets(assets, {
        ...DEFAULT_ASSET_REFINEMENT,
        resolution: "unknown",
      }),
    ).toEqual([unknown]);
    expect(
      refineAssets(assets, { ...DEFAULT_ASSET_REFINEMENT, size: "unknown" }),
    ).toEqual([unknown, font]);
    expect(
      refineAssets(assets, { ...DEFAULT_ASSET_REFINEMENT, size: "10" }),
    ).toEqual([image, smaller, webp]);
  });

  it("uses observed size only until an actual byte size is available", () => {
    const confirmed = { ...webp, size: 1024 };
    expect(
      refineAssets([confirmed], {
        ...DEFAULT_ASSET_REFINEMENT,
        size: "100",
      }),
    ).toEqual([]);
  });

  it("sorts numerically by filename and keeps unknown sizes last", () => {
    expect(
      refineAssets([image, smaller], {
        ...DEFAULT_ASSET_REFINEMENT,
        sort: "name-asc",
      }),
    ).toEqual([smaller, image]);
    expect(
      refineAssets(assets, { ...DEFAULT_ASSET_REFINEMENT, sort: "size-asc" }),
    ).toEqual([smaller, image, webp, unknown, font]);
    expect(
      refineAssets(assets, { ...DEFAULT_ASSET_REFINEMENT, sort: "size-desc" }),
    ).toEqual([webp, image, smaller, unknown, font]);
  });

  it("sorts by pixel area with stable ties and unknown dimensions last", () => {
    expect(
      refineAssets(assets, {
        ...DEFAULT_ASSET_REFINEMENT,
        sort: "resolution-desc",
      }),
    ).toEqual([image, webp, smaller, unknown, font]);
    expect(
      refineAssets(assets, {
        ...DEFAULT_ASSET_REFINEMENT,
        sort: "resolution-asc",
      }),
    ).toEqual([smaller, image, webp, unknown, font]);
  });

  it("sorts declared widths without confusing them with verified resolution", () => {
    const wide = { ...unknown, declaredImage: { width: 2400 } };
    const narrow = { ...font, declaredImage: { width: 800 } };
    expect(
      refineAssets([narrow, image, wide], {
        ...DEFAULT_ASSET_REFINEMENT,
        sort: "declared-width-desc",
      }),
    ).toEqual([wide, narrow, image]);
    expect(
      refineAssets([wide, image], {
        ...DEFAULT_ASSET_REFINEMENT,
        resolution: "720",
      }),
    ).toEqual([image]);
  });

  it("orders models by declared triangles and keeps other assets last", () => {
    const model = (id: number, triangles: number | null) =>
      asset({
        id,
        name: `model-${id}.glb`,
        format: "glb",
        category: "model",
        advancedMetadata: {
          kind: "model",
          meshes: 1,
          triangles,
          coverage: "structural",
        },
      });
    const [light, heavy, uncounted] = [
      model(11, 12),
      model(12, 90_000),
      model(13, null),
    ];
    expect(
      refineAssets([image, light, uncounted, heavy], {
        ...DEFAULT_ASSET_REFINEMENT,
        sort: "triangles-desc",
      }),
    ).toEqual([heavy, light, image, uncounted]);
  });

  it("treats nonfinite and invalid metadata as unknown", () => {
    const invalid = asset({
      size: Number.NaN,
      dimensions: { width: 0, height: Infinity },
    });
    expect(
      refineAssets([invalid], {
        ...DEFAULT_ASSET_REFINEMENT,
        resolution: "unknown",
        size: "unknown",
      }),
    ).toEqual([invalid]);
  });
});
