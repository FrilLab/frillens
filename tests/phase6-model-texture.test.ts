import { afterEach, describe, expect, it, vi } from "vitest";
import { createInspectionSession } from "../lib/assets/devtools";
import {
  createModelBlob,
  extractEmbeddedModelTextures,
  inspectModel,
} from "../lib/assets/model";
import { buildModelPackageZip } from "../lib/assets/package";
import { inspectTexture } from "../lib/assets/texture";
import {
  createAssetZip,
  createStructuredZip,
  validateSafeZipRelativePath,
} from "../lib/assets/zip";
import type { Asset } from "../types/asset";

const VALID_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasPreAAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

function makeValidGltfAndBin() {
  const bin = new Uint8Array(68);
  const bv = new DataView(bin.buffer);
  for (const [i, v] of [0, 0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 0].entries()) {
    bv.setFloat32(i * 4, v, true);
  }
  for (const [i, v] of [0.5, 0, 0, 1, 1, 1].entries()) {
    bv.setFloat32(36 + i * 4, v, true);
  }
  bv.setUint16(60, 0, true);
  bv.setUint16(62, 1, true);
  bv.setUint16(64, 2, true);

  const gltf = {
    asset: { version: "2.0", generator: "FrilLens Phase 6 Test" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    materials: [{ name: "Mat0" }],
    textures: [{ source: 0 }],
    images: [{ uri: "textures/albedo.png" }],
    buffers: [{ byteLength: bin.length, uri: "fixture.bin" }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 24 },
      { buffer: 0, byteOffset: 60, byteLength: 6 },
    ],
    accessors: [
      {
        bufferView: 0,
        byteOffset: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
      },
      {
        bufferView: 1,
        byteOffset: 0,
        componentType: 5126,
        count: 3,
        type: "VEC2",
      },
      {
        bufferView: 2,
        byteOffset: 0,
        componentType: 5123,
        count: 3,
        type: "SCALAR",
      },
    ],
  };

  return { bin, gltf };
}

function makeValidGlb(): Uint8Array<ArrayBuffer> {
  const { bin, gltf } = makeValidGltfAndBin();
  const imgPad = (4 - (VALID_PNG_BYTES.length % 4)) % 4;
  const binChunk = new Uint8Array(bin.length + VALID_PNG_BYTES.length + imgPad);
  binChunk.set(bin, 0);
  binChunk.set(VALID_PNG_BYTES, bin.length);

  const glbJson = {
    ...gltf,
    images: [{ bufferView: 3, mimeType: "image/png", name: "albedo" }],
    buffers: [{ byteLength: binChunk.length }],
    bufferViews: [
      ...gltf.bufferViews,
      { buffer: 0, byteOffset: bin.length, byteLength: VALID_PNG_BYTES.length },
    ],
  };
  const jsonRaw = new TextEncoder().encode(JSON.stringify(glbJson));
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4;
  const jsonLen = jsonRaw.length + jsonPad;
  const out = new Uint8Array(12 + 8 + jsonLen + 8 + binChunk.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, jsonLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonRaw, 20);
  out.fill(0x20, 20 + jsonRaw.length, 20 + jsonLen);
  const binOff = 20 + jsonLen;
  view.setUint32(binOff, binChunk.length, true);
  view.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binChunk, binOff + 8);
  return out;
}

function readZipNamesAndEntries(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );
  const entries = new Map<string, Uint8Array>();
  let pos = 0;
  while (
    pos + 30 <= zipBytes.length &&
    view.getUint32(pos, true) === 0x04034b50
  ) {
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = new TextDecoder().decode(
      zipBytes.subarray(nameStart, nameStart + nameLen),
    );
    entries.set(name, zipBytes.subarray(dataStart, dataStart + compSize));
    pos = dataStart + compSize;
  }
  return entries;
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

describe("Phase 6: glTF/GLB structural validation & embedded extraction (#48, #49)", () => {
  it("validates structural integrity of valid GLB and extracts exact embedded PNG bytes", () => {
    const glb = makeValidGlb();
    const details = inspectModel(glb, "glb");
    expect(details.validationCoverage).toBe("structural");
    expect(details.packageReady).toBe(true);
    expect(details.embeddedTextures).toHaveLength(1);
    expect(details.embeddedTextures[0]).toMatchObject({
      name: "albedo.png",
      mimeType: "image/png",
      width: 2,
      height: 2,
      byteLength: VALID_PNG_BYTES.length,
    });
    const extracted = extractEmbeddedModelTextures(glb, "glb");
    expect(extracted[0]?.bytes).toEqual(VALID_PNG_BYTES);
  });

  it("rejects out-of-range bufferViews, accessors, sparse indices, and truncated GLB BIN", () => {
    const { gltf } = makeValidGltfAndBin();
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

    expect(() =>
      inspectModel(
        enc({
          ...gltf,
          bufferViews: [{ buffer: 0, byteOffset: 60, byteLength: 20 }],
        }),
        "gltf",
      ),
    ).toThrow("bufferView exceeds buffer length");

    expect(() =>
      inspectModel(
        enc({
          ...gltf,
          accessors: [
            {
              bufferView: 0,
              byteOffset: 24,
              componentType: 5126,
              count: 3,
              type: "VEC3",
            },
          ],
        }),
        "gltf",
      ),
    ).toThrow("accessor exceeds bufferView length");

    expect(() =>
      inspectModel(
        enc({
          ...gltf,
          accessors: [
            {
              bufferView: 0,
              byteOffset: 0,
              componentType: 5126,
              count: 3,
              type: "VEC3",
              sparse: {
                count: 20,
                indices: { bufferView: 2, componentType: 5123 },
                values: { bufferView: 0 },
              },
            },
          ],
        }),
        "gltf",
      ),
    ).toThrow("invalid sparse accessor count");

    expect(() =>
      inspectModel(
        enc({
          ...gltf,
          textures: [{ extensions: { KHR_texture_basisu: { source: 9 } } }],
        }),
        "gltf",
      ),
    ).toThrow("invalid extension texture reference");

    // Truncated GLB BIN chunk
    const validGlb = makeValidGlb();
    const truncated = validGlb.slice(0, validGlb.length - 8);
    const tv = new DataView(truncated.buffer);
    tv.setUint32(8, truncated.length, true);
    expect(() => inspectModel(truncated, "glb")).toThrow();
  });

  it("marks unsupported required extensions and accepts models above 5 MiB within 16 MiB budget", () => {
    const { gltf } = makeValidGltfAndBin();
    const dracoDetails = inspectModel(
      new TextEncoder().encode(
        JSON.stringify({
          ...gltf,
          extensionsUsed: ["KHR_draco_mesh_compression"],
          extensionsRequired: ["KHR_draco_mesh_compression"],
        }),
      ),
      "gltf",
    );
    expect(dracoDetails.validationCoverage).toBe("unsupported_extension");

    // 6 MiB model payload (over 5 MiB raster limit, under 16 MiB MAX_MODEL_BYTES)
    const largeBuffer = " ".repeat(6 * 1024 * 1024);
    const largeJson =
      JSON.stringify({
        asset: { version: "2.0" },
      }) + largeBuffer;
    const blob = createModelBlob(largeJson, "", "gltf");
    expect(blob.size).toBeGreaterThan(5 * 1024 * 1024);
  });
});

describe("Phase 6: multi-file glTF recorded resolution & safe packaging (#49, #50)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves recorded .bin + nested texture from DevTools HAR without fetch and builds offline ZIP", async () => {
    const { bin, gltf } = makeValidGltfAndBin();
    const gltfBytes = new TextEncoder().encode(JSON.stringify(gltf, null, 2));
    const binB64 = encodeBase64(bin);
    const pngB64 = encodeBase64(VALID_PNG_BYTES);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const harEntries = [
      {
        startedDateTime: new Date(1000).toISOString(),
        request: {
          method: "GET",
          url: "https://example.test/models/scene.gltf",
        },
        response: {
          status: 200,
          content: { mimeType: "model/gltf+json", size: gltfBytes.length },
        },
        getContent: (cb: (content: string, encoding: string) => void) =>
          cb(new TextDecoder().decode(gltfBytes), ""),
      },
      {
        startedDateTime: new Date(1010).toISOString(),
        request: {
          method: "GET",
          url: "https://example.test/models/fixture.bin",
        },
        response: {
          status: 200,
          content: { mimeType: "application/octet-stream", size: bin.length },
        },
        getContent: (cb: (content: string, encoding: string) => void) =>
          cb(binB64, "base64"),
      },
      {
        startedDateTime: new Date(1020).toISOString(),
        request: {
          method: "GET",
          url: "https://example.test/models/textures/albedo.png",
        },
        response: {
          status: 200,
          content: { mimeType: "image/png", size: VALID_PNG_BYTES.length },
        },
        getContent: (cb: (content: string, encoding: string) => void) =>
          cb(pngB64, "base64"),
      },
    ];

    vi.stubGlobal("chrome", {
      devtools: {
        network: {
          onRequestFinished: { addListener: vi.fn(), removeListener: vi.fn() },
          onNavigated: { addListener: vi.fn(), removeListener: vi.fn() },
          getHAR: (cb: (log: { entries: unknown[] }) => void) =>
            cb({ entries: harEntries }),
        },
        inspectedWindow: {
          eval: (_expr: string, cb: (res: unknown) => void) =>
            cb({ timeOrigin: 500, origin: "https://example.test" }),
        },
      },
    });

    let currentAssets: Asset[] = [];
    const session = createInspectionSession(
      (list) => {
        currentAssets = list;
      },
      () => {},
    );
    session.start();

    const modelAsset = currentAssets.find((a) => a.format === "gltf");
    expect(modelAsset).toBeDefined();
    expect(currentAssets.some((a) => a.name.endsWith(".bin"))).toBe(false);
    if (!modelAsset) throw new Error("missing model asset");

    const modelBlob = await session.read(modelAsset);
    const details = await session.modelDetails(modelAsset, modelBlob);
    expect(details.validationCoverage).toBe("structural");
    expect(details.packageReady).toBe(true);
    expect(details.dependencies).toHaveLength(2);
    expect(
      details.dependencies.every(
        (d) => d.status === "present" || d.status === "validated",
      ),
    ).toBe(true);

    const built = await session.modelPackage?.(modelAsset, modelBlob);
    expect(built).toBeDefined();
    if (!built) throw new Error("missing built package");
    expect(built.derivedManifest).toBe(false);
    expect(built.fileCount).toBe(3);
    expect(fetchSpy).not.toHaveBeenCalled();

    const unpacked = readZipNamesAndEntries(
      new Uint8Array(await built.blob.arrayBuffer()),
    );
    expect([...unpacked.keys()]).toEqual([
      "scene.gltf",
      "fixture.bin",
      "textures/albedo.png",
    ]);
    expect(unpacked.get("fixture.bin")).toEqual(bin);
    expect(unpacked.get("textures/albedo.png")).toEqual(VALID_PNG_BYTES);
    expect(unpacked.get("scene.gltf")).toEqual(gltfBytes);
    session.stop();
  });

  it("blocks incomplete package, rejects unsafe ZIP paths, and keeps createAssetZip flat", async () => {
    const { gltf } = makeValidGltfAndBin();
    const gltfBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const details = inspectModel(gltfBytes, "gltf");
    expect(details.validationCoverage).toBe("incomplete_dependencies");
    expect(details.packageReady).toBe(false);

    await expect(
      buildModelPackageZip({
        modelBytes: gltfBytes,
        format: "gltf",
        modelFilename: "scene.gltf",
        details,
        loadDependency: async () => null,
      }),
    ).rejects.toThrow("incomplete_dependencies");

    expect(validateSafeZipRelativePath("../secret.png")).toBeNull();
    expect(validateSafeZipRelativePath("%2e%2e/secret.png")).toBeNull();
    expect(validateSafeZipRelativePath("/abs/path.png")).toBeNull();
    expect(validateSafeZipRelativePath("dir\\file.png")).toBeNull();
    expect(validateSafeZipRelativePath("sub/CON.png")).toBeNull();
    expect(validateSafeZipRelativePath("textures/albedo.png")).toBe(
      "textures/albedo.png",
    );

    const tiny = new Uint8Array([1, 2, 3]);
    expect(() =>
      createStructuredZip([
        { name: "textures/albedo.png", bytes: tiny },
        { name: "Textures/ALBEDO.PNG", bytes: tiny },
      ]),
    ).toThrow("duplicate package path");

    // Generic batch ZIP continues flattening paths
    const flatZip = createAssetZip([
      { name: "textures/albedo.png", bytes: tiny },
    ]);
    const flatEntries = readZipNamesAndEntries(
      new Uint8Array(await flatZip.arrayBuffer()),
    );
    expect([...flatEntries.keys()]).toEqual(["albedo.png"]);
  });

  it("rewrites only derived package manifest when query string stripped from dependency URI", async () => {
    const { bin, gltf } = makeValidGltfAndBin();
    const gltfWithQuery = {
      ...gltf,
      images: [{ uri: "textures/albedo.png?token=abc" }],
    };
    const originalBytes = new TextEncoder().encode(
      JSON.stringify(gltfWithQuery),
    );
    const built = await buildModelPackageZip({
      modelBytes: originalBytes,
      format: "gltf",
      modelFilename: "scene.gltf",
      details: inspectModel(originalBytes, "gltf", {
        resolveDependency: (req) => ({
          status: "present",
          matchedAsset: req.role === "buffer" ? "fixture.bin" : "albedo.png",
        }),
      }),
      loadDependency: async (dep) =>
        dep.role === "buffer" ? bin : VALID_PNG_BYTES,
    });
    expect(built.derivedManifest).toBe(true);
    const unpacked = readZipNamesAndEntries(
      new Uint8Array(await built.blob.arrayBuffer()),
    );
    const derivedJson = new TextDecoder().decode(unpacked.get("scene.gltf"));
    expect(derivedJson).not.toContain("token=abc");
    expect(derivedJson).toContain("textures/albedo.png");
    // Original buffer untouched
    expect(new TextDecoder().decode(originalBytes)).toContain("token=abc");
  });
});

describe("Phase 6: KTX2 & Radiance HDR payload validation (#51)", () => {
  it("validates complete KTX2 payloads and rejects corrupt level ranges", () => {
    const width = 4;
    const height = 4;
    const pixelBytes = width * height * 4;
    const dfdOffset = 80 + 24;
    const dfdLength = 44;
    const dataOffset = dfdOffset + dfdLength;
    const ktx2 = new Uint8Array(dataOffset + pixelBytes);
    ktx2.set(
      [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a],
      0,
    );
    const dv = new DataView(ktx2.buffer);
    dv.setUint32(12, 37, true);
    dv.setUint32(16, 1, true);
    dv.setUint32(20, width, true);
    dv.setUint32(24, height, true);
    dv.setUint32(36, 1, true);
    dv.setUint32(40, 1, true);
    dv.setUint32(48, dfdOffset, true);
    dv.setUint32(52, dfdLength, true);
    dv.setUint32(dfdOffset, dfdLength, true);
    dv.setBigUint64(80, BigInt(dataOffset), true);
    dv.setBigUint64(88, BigInt(pixelBytes), true);
    dv.setBigUint64(96, BigInt(pixelBytes), true);

    expect(inspectTexture(ktx2, "ktx2")).toMatchObject({
      format: "ktx2",
      width: 4,
      height: 4,
      validationStatus: "validated_payload",
    });

    // Truncated level payload
    expect(() =>
      inspectTexture(ktx2.subarray(0, dataOffset + 8), "ktx2"),
    ).toThrow("invalid KTX2 level range");

    // Unsupported compression scheme reported clearly
    dv.setUint32(44, 99, true);
    expect(inspectTexture(ktx2, "ktx2").validationStatus).toBe(
      "unsupported_compression",
    );
  });

  it("distinguishes validated HDR payloads vs truncated/header-only HDR and rejects bad RLE", () => {
    const header = "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 4 +X 4\n";
    const full = new Uint8Array(header.length + 4 * 4 * 4);
    full.set(new TextEncoder().encode(header), 0);
    expect(inspectTexture(full, "hdr")).toMatchObject({
      width: 4,
      height: 4,
      orientation: "-Y +X",
      validationStatus: "validated_payload",
    });

    const truncatedHdr = new TextEncoder().encode(
      `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 16\n${"\x00".repeat(32)}`,
    );
    expect(inspectTexture(truncatedHdr, "hdr").validationStatus).toBe(
      "truncated",
    );

    // Bad RLE scanline width on 8-pixel scanline
    const badRleHeader = "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 8\n";
    const badRle = new Uint8Array(badRleHeader.length + 4);
    badRle.set(new TextEncoder().encode(badRleHeader), 0);
    badRle.set([2, 2, 0, 99], badRleHeader.length);
    expect(() => inspectTexture(badRle, "hdr")).toThrow(
      "invalid HDR scanline width",
    );
  });
});
