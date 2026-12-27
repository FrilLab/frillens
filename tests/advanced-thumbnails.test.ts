import { createRequire } from "node:module";
import {
  Box3,
  BufferGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  Vector3,
} from "three";
import { describe, expect, it } from "vitest";
import { basisTextureLayout } from "../lib/assets/basis-texture";
import { inspectModel, modelRenderAdmission } from "../lib/assets/model";
import { MAX_ASSET_BYTES } from "../lib/assets/resource";
import { canAutoThumbnail } from "../lib/assets/thumbnail-policy";
import { modelBounds } from "../lib/rendering/model-source";
import { projectTexture, texturePixels } from "../lib/rendering/texture-view";
import {
  createCompressedFixtures,
  createFixtureAssets,
  type MeshoptFixtureEncoder,
  makeLargeFixtureGlb,
  makeMeshoptFixtureGlb,
  makeSolidFixturePng,
} from "../scripts/fixtures/assets.mjs";
import type { Asset } from "../types/asset";

const { models } = createFixtureAssets();
Object.assign(models, createCompressedFixtures());
const modelFile = (name: string) => {
  const entry = models[name];
  if (!entry) throw new Error(`missing fixture ${name}`);
  return entry[1];
};
const fixture = (name: string) => new Uint8Array(modelFile(name));
const asBlob = (bytes: Uint8Array<ArrayBuffer>, type: string) =>
  new Blob([bytes], { type });
const signal = new AbortController().signal;
const target = { width: 192, height: 112 };

describe("automatic model render admission", () => {
  it("admits complete GLB, self-contained glTF and local Meshopt", async () => {
    expect(
      modelRenderAdmission(fixture("fixture.glb"), "glb", true).allowed,
    ).toBe(true);
    const gltf = JSON.parse(new TextDecoder().decode(fixture("fixture.gltf")));
    gltf.buffers[0].uri = `data:application/octet-stream;base64,${Buffer.from(fixture("fixture.bin")).toString("base64")}`;
    gltf.images[0].uri = `data:image/png;base64,${Buffer.from(fixture("textures/albedo.png")).toString("base64")}`;
    expect(
      modelRenderAdmission(
        new TextEncoder().encode(JSON.stringify(gltf)),
        "gltf",
        true,
      ).allowed,
    ).toBe(true);
    const require = createRequire(import.meta.url);
    const encoder = createRequire(require.resolve("@types/three/package.json"))(
      "meshoptimizer/encoder",
    ) as {
      MeshoptEncoder: {
        ready: Promise<void>;
        encodeGltfBuffer: MeshoptFixtureEncoder;
      };
    };
    const { MeshoptEncoder } = encoder;
    await MeshoptEncoder.ready;
    const meshopt = makeMeshoptFixtureGlb(
      modelFile("fixture.glb"),
      MeshoptEncoder.encodeGltfBuffer.bind(MeshoptEncoder),
    );
    expect(modelRenderAdmission(meshopt, "glb", true)).toEqual({
      allowed: true,
      meshopt: true,
    });
    gltf.extensionsUsed = ["KHR_draco_mesh_compression"];
    expect(
      modelRenderAdmission(
        new TextEncoder().encode(JSON.stringify(gltf)),
        "gltf",
        true,
      ),
    ).toEqual({ allowed: false, reason: "extensions" });
  });

  it("admits declared Draco geometry and locally embedded Basis textures", () => {
    for (const [name, format] of [
      ["draco.glb", "glb"],
      ["draco.gltf", "gltf"],
      ["draco-basis.glb", "glb"],
    ] as const) {
      const result = modelRenderAdmission(fixture(name), format, true);
      expect(result).toMatchObject({
        allowed: true,
        draco: { 2: { points: 3, indices: 3 } },
        ...(name === "draco-basis.glb"
          ? { basis: { maxPixels: 4_000_000 } }
          : {}),
      });
    }
    expect(
      modelRenderAdmission(fixture("oversized-draco.glb"), "glb", true),
    ).toMatchObject({ allowed: false });
  });

  it("checks complete Basis mip, metadata and decoded allocation ranges before decoding", () => {
    for (const [name, etc1s] of [
      ["etc1s.ktx2", true],
      ["uastc.ktx2", false],
    ] as const) {
      expect(basisTextureLayout(fixture(name), 2_000_000)).toMatchObject({
        width: 12,
        height: 8,
        pixels: 127,
        etc1s,
        mips: [
          { width: 12, height: 8 },
          { width: 6, height: 4 },
          { width: 3, height: 2 },
          { width: 1, height: 1 },
        ],
      });
      expect(() => basisTextureLayout(fixture(name), 126)).toThrow();
    }
    for (const bad of [
      "truncated-basis.ktx2",
      "oversized-basis.ktx2",
      "compressed.ktx2",
    ])
      expect(() => basisTextureLayout(fixture(bad), 2_000_000)).toThrow();
    const overlap = fixture("uastc.ktx2");
    const view = new DataView(overlap.buffer);
    view.setBigUint64(104, view.getBigUint64(80, true), true);
    expect(() => basisTextureLayout(overlap, 2_000_000)).toThrow();
  });

  it("admits >5 MiB GLBs for thumbnails when geometry budgets permit, while rejecting external dependencies and malformed input", () => {
    expect(
      modelRenderAdmission(fixture("fixture.gltf"), "gltf", true),
    ).toMatchObject({ allowed: false });
    expect(() =>
      modelRenderAdmission(fixture("fixture.glb").slice(0, 42), "glb", true),
    ).toThrow();
    const large = makeLargeFixtureGlb(
      modelFile("fixture.glb"),
      MAX_ASSET_BYTES + 1024,
    );
    expect(modelRenderAdmission(large, "glb", true)).toEqual({
      allowed: true,
    });
    expect(modelRenderAdmission(large, "glb").allowed).toBe(true);
  });

  it("keeps explicit model complexity limits independent of thumbnails", () => {
    const gltf = {
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: Array.from({ length: 513 }, () => ({})),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(gltf));
    expect(modelRenderAdmission(bytes, "gltf").allowed).toBe(true);
    expect(modelRenderAdmission(bytes, "gltf", true)).toEqual({
      allowed: false,
      reason: "budget",
    });
  });

  it("rejects empty and nonfinite bounds before renderer allocation", () => {
    expect(() => modelBounds(new Group())).toThrow("invalid model bounds");
    const geometry = new BufferGeometry();
    geometry.boundingBox = new Box3(
      new Vector3(-Infinity, 0, 0),
      new Vector3(1, 1, 1),
    );
    const material = new MeshBasicMaterial();
    const mesh = new Mesh(geometry, material);
    try {
      expect(() => modelBounds(mesh)).toThrow("invalid model bounds");
    } finally {
      geometry.dispose();
      material.dispose();
    }
  });

  it("admits quantized geometry and validated WebP extension textures", () => {
    const vertices = Buffer.alloc(24);
    vertices.writeInt16LE(32767, 2);
    vertices.writeInt16LE(-32767, 8);
    vertices.writeInt16LE(-32767, 10);
    vertices.writeInt16LE(32767, 16);
    vertices.writeInt16LE(-32767, 18);
    const webp = createFixtureAssets().images["fixture.webp"]?.[1];
    if (!webp) throw new Error("missing WebP fixture");
    const model = {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_mesh_quantization", "EXT_texture_webp"],
      extensionsRequired: ["KHR_mesh_quantization", "EXT_texture_webp"],
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      buffers: [
        {
          byteLength: vertices.length,
          uri: `data:application/octet-stream;base64,${vertices.toString("base64")}`,
        },
      ],
      bufferViews: [{ buffer: 0, byteLength: 24, byteStride: 8 }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5122,
          normalized: true,
          count: 3,
          type: "VEC3",
          min: [-32767, -32767, 0],
          max: [32767, 32767, 0],
        },
      ],
      images: [{ uri: `data:image/webp;base64,${webp.toString("base64")}` }],
      textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }],
    };
    const encode = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value));
    const bytes = encode(model);
    const glb = fixture("cdn-quantized.glb");
    expect(inspectModel(glb, "glb").validationCoverage).toBe("structural");
    expect(modelRenderAdmission(glb, "glb", true)).toEqual({
      allowed: true,
    });
    expect(inspectModel(bytes, "gltf").validationCoverage).toBe("structural");
    expect(modelRenderAdmission(bytes, "gltf", true)).toEqual({
      allowed: true,
    });
    expect(
      modelRenderAdmission(
        encode({
          ...model,
          textures: [{ extensions: { EXT_texture_webp: {} } }],
        }),
        "gltf",
        true,
      ),
    ).toEqual({ allowed: false, reason: "structure" });
    expect(
      modelRenderAdmission(
        encode({
          ...model,
          extensionsUsed: [...model.extensionsUsed, "UNKNOWN_extension"],
        }),
        "gltf",
        true,
      ),
    ).toEqual({ allowed: false, reason: "extensions" });
  });

  it("admits validated transmission with quantized geometry", () => {
    const bytes = fixture("cdn-transmission.glb");
    expect(inspectModel(bytes, "glb").validationCoverage).toBe("structural");
    for (const thumbnail of [false, true]) {
      expect(modelRenderAdmission(bytes, "glb", thumbnail)).toEqual({
        allowed: true,
      });
    }
    const model = JSON.parse(new TextDecoder().decode(fixture("fixture.gltf")));
    model.buffers[0].uri = `data:application/octet-stream;base64,${Buffer.from(fixture("fixture.bin")).toString("base64")}`;
    model.images[0].uri = `data:image/png;base64,${Buffer.from(fixture("textures/albedo.png")).toString("base64")}`;
    const extension = "KHR_materials_transmission";
    model.extensionsUsed.push(extension);
    model.extensionsRequired = [extension];
    const encode = (properties: unknown) => {
      model.materials[0].extensions = { [extension]: properties };
      return new TextEncoder().encode(JSON.stringify(model));
    };
    for (const properties of [
      {},
      { transmissionFactor: 0 },
      { transmissionFactor: 1, transmissionTexture: { index: 0 } },
    ]) {
      const source = encode(properties);
      expect(inspectModel(source, "gltf").validationCoverage).toBe(
        "structural",
      );
      expect(modelRenderAdmission(source, "gltf", true)).toEqual({
        allowed: true,
      });
    }
    for (const properties of [
      null,
      { transmissionFactor: -0.1 },
      { transmissionFactor: 1.1 },
      { transmissionFactor: "0.6" },
      { transmissionTexture: { index: 1 } },
      { transmissionTexture: { index: -1 } },
      { transmissionTexture: { index: 0, texCoord: -1 } },
    ]) {
      expect(() => modelRenderAdmission(encode(properties), "gltf")).toThrow();
    }
    const declared = encode({ transmissionFactor: 0.6 });
    expect(modelRenderAdmission(declared, "gltf").allowed).toBe(true);
    model.extensionsUsed = model.extensionsUsed.filter(
      (name: string) => name !== extension,
    );
    expect(() =>
      modelRenderAdmission(encode({ transmissionFactor: 0.6 }), "gltf"),
    ).toThrow();
  });

  it("checks physical material factors and existing texture references", () => {
    const model = JSON.parse(new TextDecoder().decode(fixture("fixture.gltf")));
    model.buffers[0].uri = `data:application/octet-stream;base64,${Buffer.from(fixture("fixture.bin")).toString("base64")}`;
    model.images[0].uri = `data:image/png;base64,${Buffer.from(fixture("textures/albedo.png")).toString("base64")}`;
    const cases = [
      {
        name: "KHR_materials_volume",
        good: {
          thicknessFactor: 0.1,
          attenuationDistance: 2,
          attenuationColor: [1, 0.5, 0.2],
          thicknessTexture: { index: 0 },
        },
        bad: [
          { thicknessFactor: -1 },
          { attenuationDistance: 0 },
          { attenuationColor: [1, 2, 0] },
          { thicknessTexture: { index: 1 } },
        ],
      },
      {
        name: "KHR_materials_sheen",
        good: { sheenColorFactor: [0.3, 0.2, 0.1], sheenRoughnessFactor: 0.5 },
        bad: [
          { sheenColorFactor: [0, 1] },
          { sheenRoughnessFactor: 2 },
          { sheenColorTexture: { index: -1 } },
        ],
      },
      {
        name: "KHR_materials_specular",
        good: { specularColorFactor: [2, 1, 0.5], specularFactor: 0.8 },
        bad: [
          { specularFactor: -1 },
          { specularColorFactor: [1, -1, 1] },
          { specularTexture: { index: 1 } },
        ],
      },
      {
        name: "KHR_materials_anisotropy",
        good: { anisotropyStrength: 0.5, anisotropyRotation: -2 },
        bad: [
          { anisotropyStrength: 1.1 },
          { anisotropyRotation: "0.5" },
          { anisotropyTexture: { index: 0, texCoord: -1 } },
        ],
      },
    ];
    for (const { name, good, bad } of cases) {
      model.extensionsUsed = [name, "KHR_materials_transmission"];
      model.extensionsRequired = [name];
      const encode = (properties: unknown) => {
        model.materials[0].extensions = {
          KHR_materials_transmission: { transmissionFactor: 0.5 },
          [name]: properties,
        };
        return new TextEncoder().encode(JSON.stringify(model));
      };
      const source = encode(good);
      expect(inspectModel(source, "gltf").validationCoverage).toBe(
        "structural",
      );
      expect(modelRenderAdmission(source, "gltf", true).allowed).toBe(true);
      expect(modelRenderAdmission(source, "gltf").allowed).toBe(true);
      for (const properties of bad)
        expect(() =>
          modelRenderAdmission(encode(properties), "gltf"),
        ).toThrow();
      model.extensionsUsed = ["KHR_materials_transmission"];
      expect(() => modelRenderAdmission(encode(good), "gltf")).toThrow();
    }
  });

  it("resizes bounded raster maps and falls back to geometry when the decode budget is exceeded", () => {
    const png = makeSolidFixturePng(2048, 2048);
    const uri = `data:image/png;base64,${png.toString("base64")}`;
    const model = {
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{}],
      images: Array.from({ length: 5 }, () => ({ uri })),
    };
    const encode = () => new TextEncoder().encode(JSON.stringify(model));
    expect(modelRenderAdmission(encode(), "gltf")).toEqual({ allowed: true });
    expect(modelRenderAdmission(encode(), "gltf", true)).toEqual({
      allowed: true,
      resizeRaster: Object.fromEntries(
        model.images.map((_, index) => [index, { width: 2048, height: 2048 }]),
      ),
    });
    model.images.push({ uri });
    // The detail view keeps every material and lowers the texture resolution.
    expect(modelRenderAdmission(encode(), "gltf")).toMatchObject({
      allowed: true,
      textureLimit: 1024,
    });
    expect(modelRenderAdmission(encode(), "gltf", true)).toEqual({
      allowed: true,
      geometryOnly: true,
    });
  });

  it("admits observed advanced assets without arbitrary 5 MiB size gates", () => {
    const asset: Asset = {
      id: 1,
      name: "test.glb",
      category: "model",
      format: "glb",
      size: null,
      sources: ["dom"],
      readable: true,
    };
    expect(canAutoThumbnail(asset)).toBe(true);
    expect(canAutoThumbnail({ ...asset, sources: ["network"] })).toBe(false);
    expect(
      canAutoThumbnail({
        ...asset,
        sources: ["network"],
        observedCdnAdvanced: true,
      }),
    ).toBe(true);
    expect(
      canAutoThumbnail({
        ...asset,
        observedCdnAdvanced: true,
        observedSize: MAX_ASSET_BYTES + 1,
      }),
    ).toBe(true);
    expect(canAutoThumbnail({ ...asset, observedSize: MAX_ASSET_BYTES })).toBe(
      true,
    );
    expect(
      canAutoThumbnail({ ...asset, observedSize: MAX_ASSET_BYTES + 1 }),
    ).toBe(true);
    expect(canAutoThumbnail({ ...asset, observedSize: 0 })).toBe(false);
    expect(canAutoThumbnail({ ...asset, readable: false })).toBe(false);
    expect(
      canAutoThumbnail({ ...asset, category: "font", format: "woff2" }),
    ).toBe(true);
    expect(
      canAutoThumbnail({
        ...asset,
        category: "font",
        format: "woff2",
        sources: ["network"],
      }),
    ).toBe(false);
  });
});

describe("static texture inputs", () => {
  it("decodes complete HDR with the same local tone mapping", async () => {
    const bytes = fixture("fixture.hdr");
    const type = "image/vnd.radiance";
    const hdr = await texturePixels(asBlob(bytes, type), target, signal);
    expect(hdr).toMatchObject({ width: 16, height: 16, encoding: "hdr" });
    const rgba = projectTexture(hdr, "rgb", 0);
    expect(rgba[3]).toBe(255);
    expect(rgba[2]).toBeGreaterThan(rgba[0] ?? 255);
    await expect(
      texturePixels(asBlob(bytes.slice(0, -1), type), target, signal),
    ).rejects.toThrow();
    const extra = new Uint8Array(bytes.length + 1);
    extra.set(bytes);
    await expect(
      texturePixels(asBlob(extra, type), target, signal),
    ).rejects.toThrow("trailing");
    const header = new TextEncoder().encode(
      "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 4097\n",
    );
    const oversized = new Uint8Array(header.length + 4097 * 4);
    oversized.set(header);
    await expect(
      texturePixels(asBlob(oversized, type), target, signal),
    ).rejects.toThrow("budget");
  });

  it("checks KTX2 ranges and compression, preserves alpha, and distinguishes linear RGBA", async () => {
    const type = "image/ktx2";
    const bytes = fixture("fixture.ktx2");
    bytes[151] = 128;
    const linear = await texturePixels(asBlob(bytes, type), target, signal);
    expect(linear).toMatchObject({ width: 4, height: 4, encoding: "linear8" });
    const view = new DataView(bytes.buffer);
    view.setUint32(12, 43, true);
    const srgb = await texturePixels(asBlob(bytes, type), target, signal);
    expect([...projectTexture(srgb, "rgb", 0).slice(0, 4)]).toEqual([
      17, 134, 206, 128,
    ]);
    expect(projectTexture(linear, "rgb", 0)[0]).toBeGreaterThan(17);
    await expect(
      texturePixels(asBlob(fixture("compressed.ktx2"), type), target, signal),
    ).rejects.toThrow();
    view.setBigUint64(80, 104n, true);
    await expect(
      texturePixels(asBlob(bytes, type), target, signal),
    ).rejects.toThrow("overlapping");
    view.setBigUint64(80, 0n, true);
    await expect(
      texturePixels(asBlob(bytes, type), target, signal),
    ).rejects.toThrow("range");
    await expect(
      texturePixels(asBlob(bytes, type), target, AbortSignal.abort()),
    ).rejects.toThrow();
  });

  it("selects the smallest existing mip covering the thumbnail fit", async () => {
    const base = 384 * 224 * 4;
    const mip = 192 * 112 * 4;
    const bytes = new Uint8Array(172 + base + mip);
    bytes.set(fixture("fixture.ktx2").slice(0, 80));
    const view = new DataView(bytes.buffer);
    for (const [offset, value] of [
      [20, 384],
      [24, 224],
      [40, 2],
      [48, 128],
      [128, 44],
    ] as const)
      view.setUint32(offset, value, true);
    for (const [entry, offset, size] of [
      [80, 172 + mip, base],
      [104, 172, mip],
    ] as const) {
      view.setBigUint64(entry, BigInt(offset), true);
      view.setBigUint64(entry + 8, BigInt(size), true);
      view.setBigUint64(entry + 16, BigInt(size), true);
    }
    bytes[172] = 42;
    const selected = await texturePixels(
      asBlob(bytes, "image/ktx2"),
      target,
      signal,
    );
    expect(selected).toMatchObject({ width: 192, height: 112, levels: 2 });
    expect(selected.pixels[0]).toBe(42);
  });
});
