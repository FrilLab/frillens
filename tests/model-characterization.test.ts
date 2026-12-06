import { describe, expect, it } from "vitest";
import {
  createModelBlob,
  DRACO_ATTRIBUTES,
  extractEmbeddedModelTextures,
  inspectModel,
  isModelFormat,
  MAX_RENDER_GLB_BYTES,
  modelFormat,
  modelRenderAdmission,
  sniffModelFormat,
} from "../lib/assets/model";

function buildGlb(
  jsonObj: Record<string, unknown>,
  bin?: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const rawJson = new TextEncoder().encode(JSON.stringify(jsonObj));
  const jsonPad = (4 - (rawJson.length % 4)) % 4;
  const jsonLen = rawJson.length + jsonPad;

  const binLen = bin ? bin.length + ((4 - (bin.length % 4)) % 4) : 0;
  const totalLen = 12 + 8 + jsonLen + (bin ? 8 + binLen : 0);

  const buf = new ArrayBuffer(totalLen);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  view.setUint32(0, 0x46546c67, true); // glTF
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);

  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true); // JSON
  bytes.set(rawJson, 20);
  for (let i = 0; i < jsonPad; i++) bytes[20 + rawJson.length + i] = 0x20;

  if (bin) {
    const binHeaderOffset = 20 + jsonLen;
    view.setUint32(binHeaderOffset, binLen, true);
    view.setUint32(binHeaderOffset + 4, 0x004e4942, true); // BIN
    bytes.set(bin, binHeaderOffset + 8);
  }
  return bytes;
}

function buildMinimalTriangleGlb(): Uint8Array<ArrayBuffer> {
  // 3 vertices (VEC3 float = 36 bytes) + 3 indices (UNSIGNED_SHORT = 6 bytes, padded to 8)
  const bin = new Uint8Array(44);
  const dv = new DataView(bin.buffer);
  const verts = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  for (let i = 0; i < verts.length; i++) {
    dv.setFloat32(i * 4, verts[i] ?? 0, true);
  }
  dv.setUint16(36, 0, true);
  dv.setUint16(38, 1, true);
  dv.setUint16(40, 2, true);

  return buildGlb(
    {
      asset: { version: "2.0" },
      buffers: [{ byteLength: 44 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: "VEC3",
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        {
          bufferView: 1,
          componentType: 5123,
          count: 3,
          type: "SCALAR",
        },
      ],
      meshes: [
        {
          name: "Triangle",
          primitives: [{ attributes: { POSITION: 0 }, indices: 1 }],
        },
      ],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    },
    bin,
  );
}

describe("lib/assets/model characterization", () => {
  it("identifies model formats and sniffs GLB/glTF headers", () => {
    expect(isModelFormat("glb")).toBe(true);
    expect(isModelFormat("gltf")).toBe(true);
    expect(isModelFormat("png")).toBe(false);
    expect(modelFormat("model/gltf-binary; charset=utf-8")).toBe("glb");
    expect(modelFormat("model/gltf+json")).toBe("gltf");
    expect(modelFormat("image/png")).toBeNull();

    const glb = buildMinimalTriangleGlb();
    expect(sniffModelFormat(glb)).toBe("glb");
    expect(
      sniffModelFormat(new TextEncoder().encode('{"asset":{"version":"2.0"}}')),
    ).toBe("gltf");
    expect(sniffModelFormat(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });

  it("inspects a valid minimal GLB and reports geometry and full coverage", () => {
    const glb = buildMinimalTriangleGlb();
    const details = inspectModel(glb, "glb");
    expect(details.version).toBe("2.0");
    expect(details.meshes).toBe(1);
    expect(details.geometry.primitives).toBe(1);
    expect(details.geometry.vertices).toBe(3);
    expect(details.geometry.triangles).toBe(1);
    expect(details.geometry.bounds).toEqual({ min: [0, 0, 0], max: [1, 1, 0] });
    expect(details.validationCoverage).toBe("structural");
    expect(extractEmbeddedModelTextures(glb, "glb")).toEqual([]);
  });

  it("creates typed Blobs for validated models and rejects corrupted inputs", () => {
    const glb = buildMinimalTriangleGlb();
    const b64 = Buffer.from(glb).toString("base64");
    const blob = createModelBlob(b64, "base64", "glb");
    expect(blob.type).toBe("model/gltf-binary");
    expect(blob.size).toBe(glb.byteLength);

    const gltfBlob = createModelBlob(
      JSON.stringify({ asset: { version: "2.0" } }),
      "",
      "gltf",
    );
    expect(gltfBlob.type).toBe("model/gltf+json");

    expect(() => inspectModel(new Uint8Array([0, 1, 2, 3]), "glb")).toThrow();
  });

  it("admits valid GLB for rendering and rejects unsupported required extensions or external deps", () => {
    expect(MAX_RENDER_GLB_BYTES).toBe(32 * 1024 * 1024);
    expect(DRACO_ATTRIBUTES.POSITION).toBe("position");

    const glb = buildMinimalTriangleGlb();
    const admitted = modelRenderAdmission(glb, "glb");
    expect(admitted).toEqual({ allowed: true });

    const unsupportedExtGlb = buildGlb({
      asset: { version: "2.0" },
      extensionsUsed: ["EXT_unknown_custom"],
      extensionsRequired: ["EXT_unknown_custom"],
    });
    expect(modelRenderAdmission(unsupportedExtGlb, "glb")).toEqual({
      allowed: false,
      reason: "extensions",
    });

    const externalDepGltf = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ byteLength: 16, uri: "scene.bin" }],
      }),
    );
    expect(modelRenderAdmission(externalDepGltf, "gltf")).toEqual({
      allowed: false,
      reason: "dependencies",
    });
  });
});
