import { NoColorSpace, SRGBColorSpace } from "three";
import { describe, expect, it } from "vitest";
import {
  createMaterialSample,
  defaultMaterialMode,
} from "../lib/rendering/material-preview";
import type { TexturePixels } from "../lib/rendering/texture-view";
import type { Asset } from "../types/asset";

const texture: TexturePixels = {
  width: 1,
  height: 1,
  levels: 1,
  pixels: new Uint8ClampedArray([200, 80, 30, 255]),
  encoding: "srgb",
};

describe("material sphere preview", () => {
  it("uses RGB color space only for color slots", () => {
    const { map, material } = createMaterialSample(texture, "baseColor");
    try {
      expect(map.colorSpace).toBe(SRGBColorSpace);
      expect(material.map).toBe(map);
      expect(material.normalMap).toBeNull();
    } finally {
      map.dispose();
      material.dispose();
    }
  });

  it("uses unchanged data channels for ORM and normal maps", () => {
    const { map, material } = createMaterialSample(texture, "orm");
    try {
      expect(map.colorSpace).toBe(NoColorSpace);
      expect(material.roughnessMap).toBe(map);
      expect(material.metalnessMap).toBe(map);
      expect(material.aoMap).toBe(map);
      expect(material.roughness).toBe(1);
      expect(material.metalness).toBe(1);
      expect(Array.from(map.image.data ?? [])).toEqual([200, 80, 30, 255]);
    } finally {
      map.dispose();
      material.dispose();
    }
    const normal = createMaterialSample(texture, "normal");
    try {
      expect(normal.material.normalMap).toBe(normal.map);
      expect(normal.material.map).toBeNull();
      expect(normal.map.colorSpace).toBe(NoColorSpace);
    } finally {
      normal.map.dispose();
      normal.material.dispose();
    }
  });

  it("chooses ORM only when both roles belong to the same material", () => {
    const usage = {
      modelAssetId: 1,
      modelName: "sample.glb",
      imageIndex: 0,
      materialIndex: 0,
      materialName: "Plastic",
      expectedColorSpace: "linear",
      role: "Metallic / Roughness",
    } as const;
    const usages: Asset["textureUsage"] = [
      usage,
      { ...usage, role: "Occlusion" },
    ];
    expect(defaultMaterialMode(usages)).toBe("orm");
    expect(
      defaultMaterialMode([
        usage,
        { ...usage, materialIndex: 1, role: "Occlusion" },
      ]),
    ).toBe("metallicRoughness");
    expect(defaultMaterialMode(undefined)).toBe("baseColor");
    expect(defaultMaterialMode([{ ...usage, role: "Normal" }])).toBe("normal");
  });

  it("rejects HDR, malformed pixels and dimensions outside the existing cap", () => {
    expect(() =>
      createMaterialSample({ ...texture, encoding: "hdr" }, "baseColor"),
    ).toThrow();
    expect(() =>
      createMaterialSample({ ...texture, width: 2048, height: 2048 }, "normal"),
    ).toThrow();
    expect(() =>
      createMaterialSample({ ...texture, width: 2 }, "orm"),
    ).toThrow();
  });
});
