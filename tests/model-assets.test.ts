import { describe, expect, it } from "vitest";
import { createModelBlob, inspectModel } from "../lib/assets/model";

const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

describe("glTF metadata", () => {
  const model = {
    asset: { version: "2.0" },
    meshes: [{}],
    images: [{ uri: "texture.png?private=synthetic" }],
    textures: [{ source: 0 }],
  };
  it("inspects references without exposing query strings", () => {
    expect(inspectModel(encode(model), "gltf", () => "asset-texture.png"))
      .toMatchObject({
        meshes: 1,
        textures: 1,
        references: [{ name: "texture.png", matchedAsset: "asset-texture.png" }],
      });
  });

  it("rejects wrong versions and indices", () => {
    expect(() =>
      inspectModel(encode({ asset: { version: "1.0" } }), "gltf"),
    ).toThrow();
    expect(() =>
      inspectModel(encode({ ...model, textures: [{ source: 9 }] }), "gltf"),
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
});
