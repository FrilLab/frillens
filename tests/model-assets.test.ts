import { describe, expect, it } from "vitest";
import { createModelBlob, inspectModel } from "../lib/assets/model";
import { createTextureBlob, inspectTexture } from "../lib/assets/texture";

const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

describe("glTF and texture metadata", () => {
  const model = {
    asset: { version: "2.0", generator: "FrilLens synthetic" },
    buffers: [{ byteLength: 64, uri: "scene.bin?token=synthetic" }],
    bufferViews: [{ buffer: 0, byteLength: 64 }],
    accessors: [{ bufferView: 0, type: "VEC3", count: 3 }],
    meshes: [{}],
    images: [{ uri: "texture.png?private=synthetic" }],
    textures: [{ source: 0 }],
    extensionsUsed: ["KHR_draco_mesh_compression"],
    extensionsRequired: ["KHR_draco_mesh_compression"],
  };

  it("inspects buffers, accessors, extensions, and references without exposing query strings", () => {
    const details = inspectModel(
      encode(model),
      "gltf",
      () => "asset-texture.png",
    );
    expect(details).toMatchObject({
      version: "2.0",
      generator: "FrilLens synthetic",
      meshes: 1,
      textures: 1,
      bufferViews: 1,
      accessors: 1,
      accessorTypes: ["VEC3"],
      buffers: [
        { index: 0, byteLength: 64, kind: "external", name: "scene.bin" },
      ],
      extensionsUsed: ["KHR_draco_mesh_compression"],
      extensionsRequired: ["KHR_draco_mesh_compression"],
      references: [{ name: "texture.png", matchedAsset: "asset-texture.png" }],
    });
    expect(details.notes.length).toBeGreaterThan(0);
  });

  it("derives roles only from material slots used by model primitives", () => {
    const source = {
      ...model,
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      images: [{ uri: "a.png" }, { uri: "normal.png" }],
      textures: [{ source: 0 }, { source: 1 }],
      materials: [
        {
          name: "Plastic",
          pbrMetallicRoughness: {
            baseColorTexture: { index: 0 },
            metallicRoughnessTexture: { index: 0 },
          },
          occlusionTexture: { index: 0 },
        },
        { normalTexture: { index: 1 } },
      ],
    };
    const usages = inspectModel(encode(source), "gltf").textureUsages;
    expect(
      usages?.map(({ imageIndex, role, expectedColorSpace }) => ({
        imageIndex,
        role,
        expectedColorSpace,
      })),
    ).toEqual([
      { imageIndex: 0, role: "Base Color", expectedColorSpace: "srgb" },
      {
        imageIndex: 0,
        role: "Metallic / Roughness",
        expectedColorSpace: "linear",
      },
      { imageIndex: 0, role: "Occlusion", expectedColorSpace: "linear" },
    ]);
  });

  it("rejects wrong versions and out-of-range indices", () => {
    expect(() =>
      inspectModel(encode({ asset: { version: "1.0" } }), "gltf"),
    ).toThrow();
    expect(() =>
      inspectModel(encode({ ...model, textures: [{ source: 9 }] }), "gltf"),
    ).toThrow();
    expect(() =>
      inspectModel(
        encode({ ...model, bufferViews: [{ buffer: 5, byteLength: 10 }] }),
        "gltf",
      ),
    ).toThrow();
    expect(() =>
      inspectModel(
        encode({ ...model, accessors: [{ bufferView: 4, type: "VEC3" }] }),
        "gltf",
      ),
    ).toThrow();
  });

  it("checks GLB headers and chunk bounds", () => {
    const json = JSON.stringify(model);
    const padding = (4 - (json.length % 4)) % 4;
    const chunk = new TextEncoder().encode(json + " ".repeat(padding));
    const bytes = new Uint8Array(20 + chunk.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, bytes.length, true);
    view.setUint32(12, chunk.length, true);
    view.setUint32(16, 0x4e4f534a, true);
    bytes.set(chunk, 20);
    expect(inspectModel(bytes, "glb").meshes).toBe(1);
    view.setUint32(12, chunk.length + 4, true);
    expect(() => inspectModel(bytes, "glb")).toThrow();
  });

  it("preserves a validated JSON model for download", () => {
    expect(createModelBlob(JSON.stringify(model), "", "gltf").type).toBe(
      "model/gltf+json",
    );
  });

  it("summarizes indexed, non-indexed and non-triangle primitives using declared bounds", () => {
    const model = {
      asset: { version: "2.0" },
      accessors: [
        {
          type: "VEC3",
          componentType: 5126,
          count: 4,
          min: [-1, 0, 0],
          max: [1, 2, 3],
        },
        { type: "SCALAR", componentType: 5123, count: 6 },
      ],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0 }, indices: 1 },
            { attributes: { POSITION: 0 }, mode: 5 },
            { attributes: { POSITION: 0 }, mode: 1 },
          ],
        },
      ],
    };
    const encode = () => new TextEncoder().encode(JSON.stringify(model));
    expect(inspectModel(encode(), "gltf").geometry).toEqual({
      vertices: 12,
      triangles: 4,
      primitives: 3,
      modes: [1, 4, 5],
      indexTypes: ["UNSIGNED_SHORT"],
      sparse: false,
      bounds: { min: [-1, 0, 0], max: [1, 2, 3] },
    });
    const compressed = {
      ...model,
      extensionsUsed: ["EXT_meshopt_compression"],
    };
    expect(
      inspectModel(new TextEncoder().encode(JSON.stringify(compressed)), "gltf")
        .geometry,
    ).toMatchObject({
      vertices: null,
      triangles: null,
      bounds: null,
    });
  });

  it("parses KTX2 and Radiance HDR header metadata and rejects malformed files", () => {
    const ktx2 = new Uint8Array(80);
    ktx2.set(
      [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a],
      0,
    );
    const ktxView = new DataView(ktx2.buffer);
    ktxView.setUint32(12, 37, true);
    ktxView.setUint32(20, 512, true);
    ktxView.setUint32(24, 256, true);
    ktxView.setUint32(28, 1, true);
    ktxView.setUint32(32, 1, true);
    ktxView.setUint32(36, 1, true);
    ktxView.setUint32(40, 4, true);
    ktxView.setUint32(44, 2, true);
    expect(inspectTexture(ktx2, "ktx2")).toEqual({
      format: "ktx2",
      width: 512,
      height: 256,
      depth: 1,
      levels: 4,
      layers: 1,
      faces: 1,
      encoding: "vkFormat:37 (Zstandard)",
      colorSpace: "linear",
      gpuBytes: 696320,
      validationStatus: "header_only",
      warnings: ["header_only_payload"],
    });

    const hdr = new TextEncoder().encode(
      "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 128 +X 256\n\x00",
    );
    expect(inspectTexture(hdr, "hdr")).toMatchObject({
      format: "hdr",
      width: 256,
      height: 128,
      encoding: "32-bit_rle_rgbe",
    });

    expect(() => inspectTexture(new Uint8Array(10), "ktx2")).toThrow();
    expect(() =>
      createTextureBlob(btoa("not-an-hdr"), "base64", "hdr"),
    ).toThrow();
  });
});
