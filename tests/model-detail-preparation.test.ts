import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectGlbFile } from "../lib/assets/glb-file-inspection";
import { prepareRenderGlb } from "../lib/assets/glb-render";
import { simplifyStaticGlb } from "../lib/assets/glb-simplify";
import { allocateGlb, MAX_RENDER_GLB_BYTES } from "../lib/assets/glb-writer";
import { detailTextureLimit, modelRenderAdmission } from "../lib/assets/model";
import { parseContainer } from "../lib/assets/model-container";
import {
  createModelProgressStore,
  MODEL_STAGES,
  modelProgressPercent,
} from "../lib/assets/model-progress";
import { makeSolidFixturePng } from "../scripts/fixtures/assets.mjs";

// The browser suites run the Rust header reader; here only its result matters.
vi.mock("../lib/wasm/glb", async (original) => ({
  ...(await original<typeof import("../lib/wasm/glb")>()),
  readGlbMetadata: async (file: Blob, signal: AbortSignal) => {
    signal.throwIfAborted();
    const header = new DataView(await file.slice(0, 20).arrayBuffer());
    const jsonLength = header.getUint32(12, true);
    const binOffset = 28 + jsonLength;
    return {
      jsonBytes: new Uint8Array(
        await file.slice(20, 20 + jsonLength).arrayBuffer(),
      ),
      binOffset,
      binLength: file.size - binOffset,
    };
  },
  loadGlbValueValidator: async () => () => true,
}));

const MiB = 1024 * 1024;
const signal = () => new AbortController().signal;
const blob = (bytes: Uint8Array<ArrayBuffer>) =>
  new Blob([bytes], { type: "model/gltf-binary" });
const json = (bytes: Uint8Array) =>
  JSON.parse(
    new TextDecoder().decode(
      parseContainer(bytes, "glb", bytes.length).jsonBytes,
    ),
  );

/** A flat square grid with one shared material color. */
function grid(side: number) {
  const vertices = (side + 1) ** 2;
  const positions = new Float32Array(vertices * 3);
  for (let at = 0; at < vertices; at++) {
    positions[at * 3] = (at % (side + 1)) / side;
    positions[at * 3 + 1] = Math.floor(at / (side + 1)) / side;
  }
  const indices = new Uint32Array(side * side * 6);
  for (let cell = 0; cell < side * side; cell++) {
    const a = cell + Math.floor(cell / side);
    indices.set(
      [a, a + 1, a + side + 1, a + 1, a + side + 2, a + side + 1],
      cell * 6,
    );
  }
  const binSize = positions.byteLength + indices.byteLength;
  const { bytes, bin } = allocateGlb(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [1, 2, 3] }],
      materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0 }, indices: 1, material: 0 },
          ],
        },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: vertices,
          type: "VEC3",
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        {
          bufferView: 1,
          componentType: 5125,
          count: indices.length,
          type: "SCALAR",
        },
      ],
      bufferViews: [
        { buffer: 0, byteLength: positions.byteLength },
        {
          buffer: 0,
          byteOffset: positions.byteLength,
          byteLength: indices.byteLength,
        },
      ],
      buffers: [{ byteLength: binSize }],
    },
    binSize,
    128 * MiB,
  );
  bin.set(new Uint8Array(positions.buffer));
  bin.set(new Uint8Array(indices.buffer), positions.byteLength);
  return bytes;
}

/** One triangle, one padded texture and optional unused leading bytes. */
function textured(imageBytes: number, unused: number, imageCount = 1) {
  const png = makeSolidFixturePng(2048, 2048);
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const size = Math.max(imageBytes, Math.ceil(png.length / 4) * 4);
  const binSize = unused + 36 + size * imageCount;
  const { bytes, bin } = allocateGlb(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      materials: Array.from({ length: imageCount }, (_, index) => ({
        pbrMetallicRoughness: { baseColorTexture: { index } },
      })),
      textures: Array.from({ length: imageCount }, (_, source) => ({ source })),
      images: Array.from({ length: imageCount }, (_, index) => ({
        bufferView: index + 1,
        mimeType: "image/png",
      })),
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: "VEC3",
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: unused, byteLength: 36 },
        ...Array.from({ length: imageCount }, (_, index) => ({
          buffer: 0,
          byteOffset: unused + 36 + size * index,
          byteLength: size,
        })),
      ],
      buffers: [{ byteLength: binSize }],
    },
    binSize,
    96 * MiB,
  );
  bin.set(new Uint8Array(positions.buffer), unused);
  for (let index = 0; index < imageCount; index++)
    bin.set(png, unused + 36 + size * index);
  return bytes;
}

afterEach(() => vi.unstubAllGlobals());

describe("detail model preparation", () => {
  it("passes a model that already fits through unchanged", async () => {
    const source = textured(0, 0);
    const result = await prepareRenderGlb(blob(source), signal());
    expect(result?.texturesReduced).toBe(false);
    expect(new Uint8Array((await result?.blob.arrayBuffer()) ?? [])).toEqual(
      source,
    );
  });

  it("drops unreferenced bytes and keeps geometry, materials and textures", async () => {
    const source = textured(0, 30 * MiB);
    const result = await prepareRenderGlb(blob(source), signal());
    if (!result) throw new Error("missing prepared model");
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    expect(bytes.length).toBeLessThan(MiB);
    expect(result.texturesReduced).toBe(false);
    expect(modelRenderAdmission(bytes, "glb").allowed).toBe(true);
    const model = json(bytes);
    expect(model.materials).toEqual(json(source).materials);
    const { binChunk } = parseContainer(bytes, "glb", bytes.length);
    const at = model.bufferViews[0].byteOffset;
    expect(
      new Float32Array(
        binChunk?.slice(at, at + 36).buffer ?? new ArrayBuffer(),
      ),
    ).toEqual(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  });

  it("downsizes only as many textures as the byte budget needs", async () => {
    const small = makeSolidFixturePng(1024, 1024);
    const close = vi.fn();
    const resize = vi.fn(
      async (_source: Blob, options: ImageBitmapOptions) => ({
        width: options.resizeWidth,
        height: options.resizeHeight,
        close,
      }),
    );
    vi.stubGlobal("createImageBitmap", resize);
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(
          readonly width: number,
          readonly height: number,
        ) {}
        getContext() {
          return {
            drawImage: vi.fn(),
            getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 0]) }),
          };
        }
        async convertToBlob({ type }: { type: string }) {
          return new Blob([new Uint8Array(small)], { type });
        }
      },
    );
    const progress = vi.fn();
    const source = textured(9 * MiB, 0, 3);
    const result = await prepareRenderGlb(blob(source), signal(), progress);
    if (!result) throw new Error("missing prepared model");
    expect(result.texturesReduced).toBe(true);
    expect(resize).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(result.blob.size).toBeLessThanOrEqual(MAX_RENDER_GLB_BYTES);
    expect(progress).toHaveBeenLastCalledWith(1, 1);
    const model = json(new Uint8Array(await result.blob.arrayBuffer()));
    expect(model.images).toHaveLength(3);
    expect(model.materials).toHaveLength(3);
  });

  it("stops when cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      prepareRenderGlb(blob(textured(0, 30 * MiB)), controller.signal),
    ).rejects.toThrow();
  });
});

describe("oversized static surface", () => {
  it("keeps a continuous surface, its color and its placement", async () => {
    const source = grid(500);
    const progress = vi.fn();
    const result = await simplifyStaticGlb(blob(source), signal(), progress);
    const bytes = new Uint8Array(await result.arrayBuffer());
    const model = json(bytes);
    const [positions, normals, indices] = model.accessors;
    const triangles = indices.count / 3;
    expect(triangles).toBeGreaterThan(50_000);
    expect(triangles).toBeLessThanOrEqual(300_000);
    expect(normals.count).toBe(positions.count);
    expect(model.nodes[0]).toMatchObject({ mesh: 0, translation: [1, 2, 3] });
    expect(model.materials[0].pbrMetallicRoughness.baseColorFactor).toEqual([
      1, 0, 0, 1,
    ]);
    expect(modelRenderAdmission(bytes, "glb", true).allowed).toBe(true);
    // No holes: the triangles still cover almost all of the unit square.
    const { binChunk } = parseContainer(bytes, "glb", bytes.length);
    if (!binChunk) throw new Error("missing geometry");
    const read = <T>(index: number, Type: new (buffer: ArrayBuffer) => T) => {
      const { byteOffset, byteLength } = model.bufferViews[index];
      return new Type(
        new Uint8Array(binChunk.subarray(byteOffset, byteOffset + byteLength))
          .buffer,
      );
    };
    const points = read(0, Float32Array);
    const corners = read(2, Uint32Array);
    let area = 0;
    for (let at = 0; at < corners.length; at += 3) {
      const [a = 0, b = 0, c = 0] = corners.subarray(at, at + 3);
      const x = (vertex: number) => points[vertex * 3] ?? 0;
      const y = (vertex: number) => points[vertex * 3 + 1] ?? 0;
      area +=
        ((x(b) - x(a)) * (y(c) - y(a)) - (x(c) - x(a)) * (y(b) - y(a))) / 2;
    }
    expect(area).toBeGreaterThan(0.98);
    expect(area).toBeLessThanOrEqual(1.0001);
    expect(progress).toHaveBeenLastCalledWith(500_000, 500_000);
  });

  it("rejects an index outside the vertex range", async () => {
    const source = grid(8);
    const { binChunk } = parseContainer(source, "glb", source.length);
    if (!binChunk) throw new Error("missing geometry");
    new DataView(binChunk.buffer, binChunk.byteOffset).setUint32(
      81 * 12,
      81,
      true,
    );
    await expect(simplifyStaticGlb(blob(source), signal())).rejects.toThrow(
      "Invalid vertex index",
    );
  });
});

describe("complete geometry check", () => {
  it("reads past the automatic scan budget for an opened model", async () => {
    const source = blob(grid(1700));
    expect(source.size).toBeGreaterThan(64 * MiB);
    const automatic = await inspectGlbFile(source, signal());
    expect(automatic.geometryPayload).toBe("partial");
    const progress = vi.fn();
    const complete = await inspectGlbFile(source, signal(), {
      complete: true,
      progress,
    });
    expect(complete.geometryPayload).toBe("checked");
    expect(progress.mock.calls.length).toBeGreaterThan(64);
  }, 30_000);
});

describe("detail texture resolution", () => {
  it("picks the largest shared edge inside the pixel budget", () => {
    const images = (count: number, edge: number) =>
      Array.from({ length: count }, () => ({ width: edge, height: edge }));
    expect(detailTextureLimit(images(8, 2048))).toBe(1024);
    expect(detailTextureLimit(images(1, 4096))).toBe(2048);
    expect(detailTextureLimit(images(64, 2048))).toBe(512);
  });
});

describe("model load progress", () => {
  it("moves forward across every stage and ends at 100%", () => {
    const values = MODEL_STAGES.flatMap((stage) =>
      [0, 1, 2, 3, 4].map((completed) =>
        modelProgressPercent({ stage, completed, total: 4 }),
      ),
    );
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(values.at(-1)).toBe(100);
  });

  it("clamps unknown and excess totals", () => {
    expect(
      modelProgressPercent({ stage: "download", completed: 9, total: 0 }),
    ).toBe(0);
    expect(
      modelProgressPercent({ stage: "download", completed: 9, total: 4 }),
    ).toBe(70);
    expect(
      modelProgressPercent({ stage: "open", completed: 1, total: 2, from: 0 }),
    ).toBe(50);
  });

  it("notifies current listeners only", () => {
    const store = createModelProgressStore();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.set({ stage: "verify", completed: 1, total: 2 });
    stop();
    store.set(null);
    expect(listener).toHaveBeenCalledOnce();
    expect(store.get()).toBeNull();
  });
});
