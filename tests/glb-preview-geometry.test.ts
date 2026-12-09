import { describe, expect, it } from "vitest";
import { reduceStaticPreviewGeometry } from "../lib/assets/glb-preview-geometry";
import { localGlbGeometry } from "../lib/assets/glb-staging";
import { modelRenderAdmission } from "../lib/assets/model";
import { geometryPreviewFailure } from "../lib/assets/model-preview-failure";

describe("reduced static model previews", () => {
  it("keeps positions and indices without texture or normal attributes", () => {
    const primitive = {
      attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
      indices: 3,
      material: 0,
    };
    const model = { meshes: [{ primitives: [primitive] }], materials: [{}] };
    reduceStaticPreviewGeometry(model);
    expect(primitive).toEqual({ attributes: { POSITION: 0 }, indices: 3 });
    expect(model.materials).toEqual([]);
  });

  it("rejects deformation and compressed geometry rather than dropping it", () => {
    expect(() => reduceStaticPreviewGeometry({ skins: [{}] })).toThrow(
      "GLB reduced geometry unsupported",
    );
    expect(() =>
      reduceStaticPreviewGeometry({
        extensionsRequired: ["KHR_draco_mesh_compression"],
      }),
    ).toThrow("GLB reduced geometry unsupported");
  });

  it("distinguishes a geometry budget error from an unavailable preview", () => {
    const budget = new RangeError("geometry budget");
    const unavailable = new Error("geometry unavailable");
    expect(geometryPreviewFailure(budget)).toBe("geometry_budget");
    expect(geometryPreviewFailure(unavailable)).toBe("geometry_unavailable");
  });
});

function indexedFixture(
  vertexCount: number,
  indexCount: number,
  extra: boolean,
) {
  const positionBytes = vertexCount * 12;
  const indexBytes = indexCount * 4;
  const normalBytes = extra ? positionBytes : 0;
  const bufferLength = positionBytes + indexBytes + normalBytes;
  const bufferViews = [
    { buffer: 0, byteOffset: 0, byteLength: positionBytes },
    { buffer: 0, byteOffset: positionBytes, byteLength: indexBytes },
    ...(extra
      ? [
          {
            buffer: 0,
            byteOffset: positionBytes + indexBytes,
            byteLength: normalBytes,
          },
        ]
      : []),
  ];
  const accessors = [
    {
      bufferView: 0,
      componentType: 5126,
      count: vertexCount,
      type: "VEC3",
      min: [0, 0, 0],
      max: [1, 1, 1],
    },
    {
      bufferView: 1,
      componentType: 5125,
      count: indexCount,
      type: "SCALAR",
    },
    ...(extra
      ? [
          {
            bufferView: 2,
            componentType: 5126,
            count: vertexCount,
            type: "VEC3",
          },
        ]
      : []),
  ];
  const json = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: "2.0" },
      buffers: [{ byteLength: bufferLength }],
      bufferViews,
      accessors,
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0, ...(extra ? { NORMAL: 2 } : {}) },
              indices: 1,
            },
          ],
        },
      ],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    }),
  );
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binHeader = 20 + jsonLength;
  const bytes = new Uint8Array(binHeader + 8 + bufferLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(32, 20, binHeader);
  bytes.set(json, 20);
  view.setUint32(binHeader, bufferLength, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  return bytes;
}

describe("bounded indexed model rendering", () => {
  it("admits a bounded indexed mesh with more indices than vertices", () => {
    const bytes = indexedFixture(200_000, 600_000, false);
    expect(modelRenderAdmission(bytes, "glb", true).allowed).toBe(true);
  });

  it("still rejects geometry above the vertex budget", () => {
    const bytes = indexedFixture(500_001, 3, false);
    expect(modelRenderAdmission(bytes, "glb", true)).toEqual({
      allowed: false,
      reason: "budget",
    });
  });

  it("retries a staged oversized preview using positions and indices only", async () => {
    const bytes = indexedFixture(400_000, 900_000, true);
    const original = new Blob([bytes], { type: "model/gltf-binary" });
    const preview = await localGlbGeometry(
      original,
      new AbortController().signal,
    );
    expect(preview.size).toBeLessThan(12 * 1024 * 1024);
    const admission = modelRenderAdmission(
      new Uint8Array(await preview.arrayBuffer()),
      "glb",
      true,
    );
    expect(admission.allowed).toBe(true);
    expect(original.size).toBe(bytes.length);
  });
});
