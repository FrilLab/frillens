import { NoColorSpace, SRGBColorSpace } from "three";
import { beforeEach, describe, expect, it } from "vitest";
import {
  availableAssetFilters,
  matchesAssetFilter,
} from "../lib/assets/asset-filter";
import { parseDomContext } from "../lib/assets/dom";
import { groupMaterialAssets } from "../lib/assets/material-group";
import {
  analyzeTexturePixels,
  classifyAssetSemantically,
  classifyAssetsSemantically,
  clearSemanticClassificationCache,
  mergePixelAnalysis,
} from "../lib/assets/semantic-classify";
import {
  createPbrMaterialSample,
  createPreviewGeometry,
  defaultMaterialMode,
} from "../lib/rendering/material-preview";
import type { TexturePixels } from "../lib/rendering/texture-view";
import type { Asset } from "../types/asset";
import type { SemanticClassification } from "../types/semantic";

function withSemantic(
  asset: Asset,
  semantic: SemanticClassification | undefined,
): Asset {
  return semantic ? { ...asset, semantic } : asset;
}

function makeImage(
  id: number,
  name: string,
  overrides: Partial<Asset> = {},
): Asset {
  return {
    id,
    name,
    format: name.endsWith(".png") ? "png" : "jpeg",
    category: "image",
    size: 2048,
    dimensions: { width: 1200, height: 800 },
    sources: ["dom"],
    ...overrides,
  };
}

describe("semantic asset classification & material grouping", () => {
  beforeEach(() => {
    clearSemanticClassificationCache();
  });

  it("classifies explicit GLTF texture references as confirmed without duplicating assets", () => {
    const ormAsset = makeImage(1, "mat_packed.png", {
      textureUsage: [
        {
          modelAssetId: 99,
          modelName: "crate.glb",
          imageIndex: 1,
          materialIndex: 0,
          materialName: "PaintedMetal",
          role: "Metallic / Roughness",
          expectedColorSpace: "linear",
        },
        {
          modelAssetId: 99,
          modelName: "crate.glb",
          imageIndex: 1,
          materialIndex: 0,
          materialName: "PaintedMetal",
          role: "Occlusion",
          expectedColorSpace: "linear",
        },
      ],
    });
    const baseColorAsset = makeImage(2, "mat_color.jpg", {
      textureUsage: [
        {
          modelAssetId: 99,
          modelName: "crate.glb",
          imageIndex: 0,
          materialIndex: 0,
          materialName: "PaintedMetal",
          role: "Base Color",
          expectedColorSpace: "srgb",
        },
      ],
    });

    const classified = classifyAssetsSemantically([
      { asset: ormAsset },
      { asset: baseColorAsset },
    ]);
    const ormSemantic = classified.get(1);
    const colorSemantic = classified.get(2);

    expect(ormSemantic?.confidence).toBe("confirmed");
    expect(ormSemantic?.textureMapType).toBe("orm");
    expect(ormSemantic?.isTexture).toBe(true);
    expect(ormSemantic?.roles).toContain("texture_map");
    expect(ormSemantic?.roles).toContain("image");
    expect(colorSemantic?.textureMapType).toBe("base_color");

    // Underlying format & category remain untouched.
    expect(ormAsset.format).toBe("png");
    expect(baseColorAsset.format).toBe("jpeg");

    const ormWithSemantic = withSemantic(ormAsset, ormSemantic);
    const colorWithSemantic = withSemantic(baseColorAsset, colorSemantic);
    const assetsWithSemantic = [ormWithSemantic, colorWithSemantic];
    expect(matchesAssetFilter(ormWithSemantic, "texture")).toBe(true);
    expect(matchesAssetFilter(ormWithSemantic, "image")).toBe(true);
    expect(matchesAssetFilter(colorWithSemantic, "texture")).toBe(true);
    expect(
      availableAssetFilters(assetsWithSemantic, true, false, true).has(
        "materials",
      ),
    ).toBe(true);

    const groups = groupMaterialAssets(
      assetsWithSemantic.map((asset) => ({ asset })),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.source).toBe("gltf");
    expect(groups[0]?.name).toBe("PaintedMetal");
    expect(groups[0]?.maps).toHaveLength(2);
    expect(groups[0]?.previewEligible).toBe(true);
  });

  it("classifies Textures.com-style opaque JPEG map previews via DOM context and separates material previews", () => {
    const pageHeading = "Tropical Mossy Bark 03x06 Meters";
    const inputs = [
      {
        asset: makeImage(10, "a83f11.jpg", {
          dimensions: { width: 512, height: 256 },
        }),
        url: "https://cdn.textures.example/previews/148938/a83f11.jpg",
        domContext: {
          alt: "Albedo",
          contextText: "Albedo",
          containerKey: "c1",
          pageHeading,
        },
      },
      {
        asset: makeImage(11, "b92c44.jpg", {
          dimensions: { width: 512, height: 256 },
        }),
        url: "https://cdn.textures.example/previews/148938/b92c44.jpg",
        domContext: {
          alt: "Height",
          contextText: "Height",
          containerKey: "c1",
          pageHeading,
        },
      },
      {
        asset: makeImage(12, "c10e77.jpg", {
          dimensions: { width: 512, height: 256 },
        }),
        url: "https://cdn.textures.example/previews/148938/c10e77.jpg",
        domContext: {
          alt: "Normal",
          contextText: "Normal",
          containerKey: "c1",
          pageHeading,
        },
      },
      {
        asset: makeImage(13, "d44a99.jpg", {
          dimensions: { width: 512, height: 256 },
        }),
        url: "https://cdn.textures.example/previews/148938/d44a99.jpg",
        domContext: {
          alt: "Roughness",
          contextText: "Roughness",
          containerKey: "c1",
          pageHeading,
        },
      },
      {
        asset: makeImage(14, "e55b22.jpg", {
          dimensions: { width: 512, height: 256 },
        }),
        url: "https://cdn.textures.example/previews/148938/e55b22.jpg",
        domContext: {
          alt: "Ambient Occlusion",
          contextText: "Ambient Occlusion",
          containerKey: "c1",
          pageHeading,
        },
      },
      {
        asset: makeImage(15, "hero_148938.jpg", {
          dimensions: { width: 800, height: 600 },
        }),
        url: "https://cdn.textures.example/previews/148938/hero_148938.jpg",
        domContext: {
          alt: "Tropical Mossy Bark Material Preview",
          contextText: "Material Preview",
          containerKey: "c1",
          pageHeading,
        },
      },
      {
        asset: makeImage(16, "site-logo.png", {
          dimensions: { width: 160, height: 40 },
        }),
        url: "https://cdn.textures.example/static/site-logo.png",
        domContext: {
          alt: "Site Logo",
          containerKey: "c9",
          pageHeading,
        },
      },
    ];

    const results = classifyAssetsSemantically(inputs);

    expect(results.get(10)?.textureMapType).toBe("base_color");
    expect(results.get(11)?.textureMapType).toBe("height");
    expect(results.get(12)?.textureMapType).toBe("normal");
    expect(results.get(13)?.textureMapType).toBe("roughness");
    expect(results.get(14)?.textureMapType).toBe("ambient_occlusion");

    for (const id of [10, 11, 12, 13, 14]) {
      const sem = results.get(id);
      expect(sem?.isTexture).toBe(true);
      expect(sem?.confidence).toBe("high");
    }

    // Material preview is NOT classified as a raw texture map.
    const hero = results.get(15);
    expect(hero?.isTexture).toBe(false);
    expect(hero?.roles).toContain("material_preview");

    // Site logo is NOT classified as a texture even on a texture website.
    const logo = results.get(16);
    expect(logo?.isTexture).toBe(false);
    expect(logo?.roles).toEqual(["image"]);

    const groups = groupMaterialAssets(
      inputs.map((item) => ({
        ...item,
        asset: withSemantic(item.asset, results.get(item.asset.id)),
      })),
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.source).toBe("dom_context");
    expect(groups[0]?.maps).toHaveLength(5);
    expect(groups[0]?.previewAssetIds).toEqual([15]);
    expect(groups[0]?.completeness).toBe("complete");
    expect(groups[0]?.previewEligible).toBe(true);
  });

  it("keeps rendered model screenshots out of textures despite map-like names", () => {
    const inputs = [
      "ChronographWatch.webp",
      "DiffuseTransmissionTeacup.webp",
      "SpecularSilkPouf.webp",
      "DiffuseTransmissionPlant.webp",
    ].map((name, index) => ({
      asset: makeImage(index + 100, name, {
        format: "webp",
        dimensions: { width: 1920, height: 1080 },
        ...(index === 3
          ? { category: "animation" as const, animated: true }
          : {}),
      }),
      url: `https://example.test/images/${name}`,
      domContext: {
        alt: name.replace(/\.webp$/, "").replace(/([a-z])([A-Z])/g, "$1 $2"),
        pageHeading: "glTF Sample Assets",
        containerKey: "gallery",
      },
    }));
    const results = classifyAssetsSemantically(inputs);
    for (const { asset } of inputs) {
      const semantic = results.get(asset.id);
      expect(semantic?.isTexture).toBe(false);
      expect(matchesAssetFilter(withSemantic(asset, semantic), "texture")).toBe(
        false,
      );
    }
    const plant = inputs[3]?.asset;
    if (!plant) throw new Error("missing animation fixture");
    expect(matchesAssetFilter(plant, "animation")).toBe(true);
    expect(
      groupMaterialAssets(
        inputs.map((input) => ({
          ...input,
          asset: withSemantic(input.asset, results.get(input.asset.id)),
        })),
      ),
    ).toEqual([]);
  });

  it("keeps ordinary photographs out of Texture filter and never classifies grayscale as roughness", () => {
    const photo = makeImage(20, "IMG_4821.jpg");
    const proseNormal = makeImage(21, "beach.jpg");
    const classified = classifyAssetsSemantically([
      {
        asset: photo,
        url: "https://blog.example/photos/IMG_4821.jpg",
        domContext: { alt: "Sunset over the ocean" },
      },
      {
        asset: proseNormal,
        url: "https://blog.example/photos/beach.jpg",
        domContext: {
          alt: "A normal day at the beach showing the height of the waves",
        },
      },
    ]);

    expect(classified.get(20)?.isTexture).toBe(false);
    expect(classified.get(21)?.isTexture).toBe(false);

    // Grayscale 8x8 sample must NOT classify an ordinary photo as roughness.
    const grayPixels = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < grayPixels.length; i += 4) {
      const v = (i * 7) % 256;
      grayPixels[i] = v;
      grayPixels[i + 1] = v;
      grayPixels[i + 2] = v;
      grayPixels[i + 3] = 255;
    }
    const grayAnalysis = analyzeTexturePixels(grayPixels, 8, 8);
    expect(grayAnalysis?.grayscaleRatio).toBe(1);
    expect(grayAnalysis?.suggestedMapType).toBeUndefined();

    const photoSem = classified.get(20);
    expect(photoSem).toBeDefined();
    expect(grayAnalysis).not.toBeNull();
    if (!photoSem || !grayAnalysis) return;
    const merged = mergePixelAnalysis(photoSem, grayAnalysis);
    expect(merged.isTexture).toBe(false);
    expect(merged.textureMapType).toBeUndefined();
  });

  it("detects tangent-space normal maps in low-res pixel analysis without overriding structural evidence", () => {
    const normalPixels = new Uint8ClampedArray(8 * 8 * 4);
    for (let i = 0; i < 64; i++) {
      normalPixels[i * 4] = 115 + (i % 25);
      normalPixels[i * 4 + 1] = 118 + ((i * 3) % 22);
      normalPixels[i * 4 + 2] = 235;
      normalPixels[i * 4 + 3] = 255;
    }
    const analysis = analyzeTexturePixels(normalPixels, 8, 8);
    expect(analysis?.suggestedMapType).toBe("normal");
    expect(analysis?.normalMapLikelihood).toBeGreaterThanOrEqual(0.8);

    expect(analysis).not.toBeNull();
    if (!analysis) return;

    // Explicit glTF Base Color must NOT be overridden by blue pixel analysis.
    const gltfBase = classifyAssetSemantically({
      asset: makeImage(30, "blue_paint.png", {
        textureUsage: [
          {
            modelAssetId: 1,
            modelName: "car.glb",
            imageIndex: 0,
            materialIndex: 0,
            materialName: "BluePaint",
            role: "Base Color",
            expectedColorSpace: "srgb",
          },
        ],
      }),
      pixelAnalysis: analysis,
    });
    expect(gltfBase.textureMapType).toBe("base_color");
    expect(gltfBase.confidence).toBe("confirmed");
  });

  it("does not group unrelated textures solely by matching dimensions and tracks resolution variants", () => {
    const a = makeImage(40, "brick_albedo_2k.jpg", {
      dimensions: { width: 2048, height: 2048 },
    });
    const b = makeImage(41, "wood_roughness_2k.jpg", {
      dimensions: { width: 2048, height: 2048 },
    });
    const unrelatedInputs = [
      { asset: a, url: "https://cdn.example/textures/brick_albedo_2k.jpg" },
      { asset: b, url: "https://cdn.example/textures/wood_roughness_2k.jpg" },
    ];
    const unrelatedCls = classifyAssetsSemantically(unrelatedInputs);
    const unrelatedGroups = groupMaterialAssets(
      unrelatedInputs.map((i) => ({
        ...i,
        asset: withSemantic(i.asset, unrelatedCls.get(i.asset.id)),
      })),
    );
    expect(unrelatedGroups).toHaveLength(0);

    // Related material with multiple resolution variants (1k + 4k).
    const variantInputs = [
      {
        asset: makeImage(50, "granite_albedo_1k.jpg", {
          dimensions: { width: 1024, height: 1024 },
        }),
        url: "https://cdn.example/textures/granite/granite_albedo_1k.jpg",
      },
      {
        asset: makeImage(51, "granite_albedo_4k.jpg", {
          dimensions: { width: 4096, height: 4096 },
        }),
        url: "https://cdn.example/textures/granite/granite_albedo_4k.jpg",
      },
      {
        asset: makeImage(52, "granite_normalgl_4k.jpg", {
          dimensions: { width: 4096, height: 4096 },
        }),
        url: "https://cdn.example/textures/granite/granite_normalgl_4k.jpg",
      },
    ];
    const variantCls = classifyAssetsSemantically(variantInputs);
    const variantGroups = groupMaterialAssets(
      variantInputs.map((i) => ({
        ...i,
        asset: withSemantic(i.asset, variantCls.get(i.asset.id)),
      })),
    );
    expect(variantGroups).toHaveLength(1);
    expect(variantGroups[0]?.variants?.map((v) => v.label)).toEqual([
      "1k",
      "4k",
    ]);
  });

  it("supports extensible video_poster role and sanitizes untrusted DOM context", () => {
    const poster = classifyAssetSemantically({
      asset: makeImage(60, "poster.jpg"),
      domContext: { isVideoPoster: true },
    });
    expect(poster.roles).toContain("video_poster");
    expect(poster.isTexture).toBe(false);
    expect(poster.confidence).toBe("confirmed");

    const parsed = parseDomContext({
      alt: "Normal\u0000  Map",
      containerKey: "c12",
      dataAttrs: {
        "data-map": "roughness",
        "invalid-attr": "ignored",
      },
    });
    expect(parsed?.alt).toBe("Normal Map");
    expect(parsed?.containerKey).toBe("c12");
    expect(parsed?.dataAttrs).toEqual({ "data-map": "roughness" });
  });

  it("builds multi-map PBR material with correct color spaces, geometry variants, and graceful fallback", () => {
    const samplePixel: TexturePixels = {
      width: 2,
      height: 2,
      levels: 1,
      pixels: new Uint8ClampedArray(2 * 2 * 4).fill(180),
      encoding: "srgb",
    };

    const sample = createPbrMaterialSample({
      baseColor: samplePixel,
      normal: samplePixel,
      roughness: samplePixel,
      metalness: samplePixel,
      ambientOcclusion: samplePixel,
      displacement: samplePixel,
      emissive: samplePixel,
      opacity: samplePixel,
    });
    try {
      expect(sample.material.map?.colorSpace).toBe(SRGBColorSpace);
      expect(sample.material.emissiveMap?.colorSpace).toBe(SRGBColorSpace);
      expect(sample.material.normalMap?.colorSpace).toBe(NoColorSpace);
      expect(sample.material.roughnessMap?.colorSpace).toBe(NoColorSpace);
      expect(sample.material.metalnessMap?.colorSpace).toBe(NoColorSpace);
      expect(sample.material.aoMap?.colorSpace).toBe(NoColorSpace);
      expect(sample.material.displacementMap?.colorSpace).toBe(NoColorSpace);
      expect(sample.material.alphaMap?.colorSpace).toBe(NoColorSpace);
      expect(sample.material.transparent).toBe(true);
    } finally {
      sample.dispose();
    }

    // Incomplete material (only normal map) gracefully falls back.
    const partial = createPbrMaterialSample({ normal: samplePixel });
    try {
      expect(partial.material.map).toBeNull();
      expect(partial.material.normalMap).not.toBeNull();
      expect(partial.material.roughness).toBe(0.55);
    } finally {
      partial.dispose();
    }

    for (const kind of ["sphere", "cube", "plane"] as const) {
      const geo = createPreviewGeometry(kind);
      expect(geo.getAttribute("uv1")).toBeDefined();
      geo.dispose();
    }

    expect(
      defaultMaterialMode(undefined, {
        roles: ["texture_map"],
        textureMapType: "displacement",
        confidence: "high",
        evidence: [],
        isTexture: true,
      }),
    ).toBe("displacement");
  });
});
