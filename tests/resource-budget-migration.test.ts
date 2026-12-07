import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { advancedPreviewIssue } from "../lib/assets/asset-trust";
import { inspectBinaryDetails } from "../lib/assets/binary-inspection";
import { inspectFontBlob } from "../lib/assets/font";
import {
  canAutoPreviewFont,
  canAutoVerifyFont,
} from "../lib/assets/font-thumbnail";
import { acquireGlbGeometryThumbnail } from "../lib/assets/glb-range";
import { sequenceDimensions } from "../lib/assets/image-sequence";
import { inspectModel, modelRenderAdmission } from "../lib/assets/model";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
} from "../lib/assets/native-download";
import {
  completeBufferLimitForFormat,
  selectAcquisitionStrategy,
} from "../lib/assets/processing-policy";
import { canReadAsset } from "../lib/assets/resource";
import { largeMediaRoute } from "../lib/assets/stream-media";
import { canAutoThumbnail } from "../lib/assets/thumbnail-policy";
import { createThumbnailStore } from "../lib/assets/thumbnail-queue";
import {
  createFixtureAssets,
  makeLargeFixtureGlb,
  makeSolidFixturePng,
} from "../scripts/fixtures/assets.mjs";
import type { Asset, AssetFormat } from "../types/asset";

const MiB = 1024 * 1024;
const REPRESENTATIVE_SIZES = [
  1 * MiB,
  5 * MiB,
  16 * MiB,
  32 * MiB,
  64 * MiB,
  128 * MiB,
  256 * MiB,
  512 * MiB,
  1024 * MiB,
] as const;

function makeAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 1,
    name: "fixture.bin",
    category: "image",
    format: "png",
    size: 1 * MiB,
    sources: ["dom"],
    readable: true,
    ...overrides,
  };
}

describe("Resource-budget migration across representative sizes (1 MiB -> 1 GiB + unknown)", () => {
  it("selects valid non-rejecting acquisition strategies across all asset categories and sizes", () => {
    const categories: Array<{
      format: AssetFormat;
      expectedLargeStrategy: "range" | "stream" | "prefix" | "native_only";
    }> = [
      { format: "png", expectedLargeStrategy: "stream" },
      { format: "jpeg", expectedLargeStrategy: "stream" },
      { format: "gif", expectedLargeStrategy: "stream" },
      { format: "webp", expectedLargeStrategy: "stream" },
      { format: "avif", expectedLargeStrategy: "stream" },
      { format: "svg", expectedLargeStrategy: "native_only" },
      { format: "mp4", expectedLargeStrategy: "stream" },
      { format: "mov", expectedLargeStrategy: "stream" },
      { format: "m4a", expectedLargeStrategy: "stream" },
      { format: "wav", expectedLargeStrategy: "stream" },
      { format: "mp3", expectedLargeStrategy: "stream" },
      { format: "webm", expectedLargeStrategy: "prefix" },
      { format: "ogg", expectedLargeStrategy: "prefix" },
      { format: "flac", expectedLargeStrategy: "prefix" },
      { format: "ttf", expectedLargeStrategy: "prefix" },
      { format: "woff2", expectedLargeStrategy: "prefix" },
      { format: "glb", expectedLargeStrategy: "range" },
      { format: "gltf", expectedLargeStrategy: "native_only" },
      { format: "hdr", expectedLargeStrategy: "stream" },
      { format: "ktx2", expectedLargeStrategy: "prefix" },
    ];

    for (const { format, expectedLargeStrategy } of categories) {
      const limit = completeBufferLimitForFormat(format);
      for (const size of REPRESENTATIVE_SIZES) {
        const strategy = selectAcquisitionStrategy({ format, size });
        if (size <= limit) {
          expect(strategy, `${format} @ ${size}`).toBe("complete");
        } else {
          expect(strategy, `${format} @ ${size}`).toBe(expectedLargeStrategy);
        }
        expect(canReadAsset({ size, format })).toBe(true);
      }
      // Unknown Content-Length must never automatically reject.
      expect(canReadAsset({ size: null, format })).toBe(true);
      expect(selectAcquisitionStrategy({ format, size: null })).not.toBe(
        "native_only",
      );
    }
  });

  it("allows native preview and unverified original download for large observed images, models, textures, fonts, and media", () => {
    for (const size of REPRESENTATIVE_SIZES) {
      const png = makeAsset({
        name: "photo.png",
        category: "image",
        format: "png",
        size,
        dimensions: { width: 1920, height: 1080 },
      });
      expect(canPreviewNative(png)).toBe(true);
      expect(
        canDownloadUnverifiedOriginal(png, "https://example.test/photo.png"),
      ).toBe(true);

      const mp4 = makeAsset({
        name: "clip.mp4",
        category: "video",
        format: "mp4",
        size,
      });
      expect(largeMediaRoute(mp4)).toBe(size <= 32 * MiB ? "body" : "stream");
      expect(
        canDownloadUnverifiedOriginal(mp4, "https://example.test/clip.mp4"),
      ).toBe(true);

      const glb = makeAsset({
        name: "scene.glb",
        category: "model",
        format: "glb",
        size,
      });
      expect(canAutoThumbnail(glb)).toBe(true);
      expect(advancedPreviewIssue(glb)).toBeUndefined();
      if (size > 16 * MiB) {
        expect(
          canDownloadUnverifiedOriginal(glb, "https://example.test/scene.glb"),
        ).toBe(true);
      }

      const font = makeAsset({
        name: "cjk.woff2",
        category: "font",
        format: "woff2",
        size,
      });
      expect(canAutoVerifyFont(font)).toBe(true);
      expect(canAutoPreviewFont(font)).toBe(true);
    }
  });

  it("admits >5 MiB and >16 MiB GLB thumbnails by actual geometry/texture budgets and falls back to geometry-only snapshots", () => {
    const fixtures = createFixtureAssets();
    const baseGlb = fixtures.models["fixture.glb"]?.[1];
    if (!baseGlb) throw new Error("missing fixture.glb");

    // 6 MiB and 20 MiB GLBs with small geometry must be admitted for thumbnails.
    for (const targetSize of [6 * MiB, 20 * MiB]) {
      const largeGlb = makeLargeFixtureGlb(baseGlb, targetSize);
      const admission = modelRenderAdmission(largeGlb, "glb", true);
      expect(admission).toEqual({ allowed: true });
    }

    // Oversized textures in thumbnail mode fall back to geometry-only instead of rejecting.
    const png = makeSolidFixturePng(2048, 2048);
    const uri = `data:image/png;base64,${png.toString("base64")}`;
    const heavyTextureModel = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{}],
        images: Array.from({ length: 6 }, () => ({ uri })),
      }),
    );
    expect(modelRenderAdmission(heavyTextureModel, "gltf", true)).toEqual({
      allowed: true,
      geometryOnly: true,
    });

    // Actual geometry/node complexity budget still rejects safely.
    const tooComplexModel = new TextEncoder().encode(
      JSON.stringify({
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: Array.from({ length: 600 }, () => ({})),
      }),
    );
    expect(modelRenderAdmission(tooComplexModel, "gltf", true)).toEqual({
      allowed: false,
      reason: "budget",
    });
  });

  it("reuses Inspector scene snapshots via ThumbnailStore.seed without re-rendering", () => {
    const store = createThumbnailStore();
    const key = "42:1:glb:192x112-v1";
    const png = new Blob([new Uint8Array(makeSolidFixturePng(192, 112))], {
      type: "image/png",
    });
    let notified = 0;
    const unsubscribe = store.subscribe(key, () => {
      notified++;
    });
    store.seed(key, png);
    expect(notified).toBe(1);
    expect(store.get(key)).toMatch(/^blob:/);

    // Subsequent request for the seeded key must hit cache without invoking render.
    let renderCalled = false;
    store.request(key, async () => {
      renderCalled = true;
      return png;
    });
    expect(renderCalled).toBe(false);
    unsubscribe();
    store.clear();
  });

  it("validates 1 GiB ISO/WAV/GLB containers in Rust/WASM with O(1) working memory", async () => {
    const wasmJsUrl = pathToFileURL(resolve("public/wasm/frillens.js")).href;
    const core = (await import(/* @vite-ignore */ wasmJsUrl)) as {
      initSync: (opts: { module: Uint8Array }) => void;
      GlbHeaders: new (
        header: Uint8Array,
        total: number,
      ) => {
        chunk(h: Uint8Array): number;
        finished(): boolean;
        free(): void;
      };
      IsoValidation: new (
        quicktime: boolean,
      ) => {
        push(chunk: Uint8Array): number;
        finish(): number;
        free(): void;
      };
      WaveValidation: new () => {
        push(chunk: Uint8Array): number;
        finish(): number;
        free(): void;
      };
    };
    core.initSync({
      module: new Uint8Array(
        readFileSync(resolve("public/wasm/frillens_bg.wasm")),
      ),
    });

    // 1) GLB layout validator accepts 1 GiB (u32 total) without reading payload bytes.
    const oneGiB = 1024 * 1024 * 1024;
    const glbHeader = new Uint8Array(12);
    const glbView = new DataView(glbHeader.buffer);
    glbHeader.set([0x67, 0x6c, 0x54, 0x46], 0); // glTF
    glbView.setUint32(4, 2, true);
    glbView.setUint32(8, oneGiB, true);
    const glbLayout = new core.GlbHeaders(glbHeader, oneGiB);
    try {
      const jsonChunkHeader = new Uint8Array(8);
      new DataView(jsonChunkHeader.buffer).setUint32(0, 16, true);
      jsonChunkHeader.set([0x4a, 0x53, 0x4f, 0x4e], 4); // JSON
      expect(glbLayout.chunk(jsonChunkHeader)).toBe(36);
      const binLen = oneGiB - 36 - 8;
      const binChunkHeader = new Uint8Array(8);
      new DataView(binChunkHeader.buffer).setUint32(0, binLen, true);
      binChunkHeader.set([0x42, 0x49, 0x4e, 0x00], 4); // BIN\0
      expect(glbLayout.chunk(binChunkHeader)).toBe(oneGiB);
      expect(glbLayout.finished()).toBe(true);
    } finally {
      glbLayout.free();
    }

    // 2) ISO BMFF streaming validator processes >512 MiB (600 MiB) in 1 MiB chunks.
    const iso = new core.IsoValidation(false);
    try {
      const ftyp = new Uint8Array([
        0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0,
      ]);
      expect(iso.push(ftyp)).toBe(0);
      const mdatPayload = 600 * MiB;
      const mdatHeader = new Uint8Array(8);
      new DataView(mdatHeader.buffer).setUint32(0, mdatPayload + 8, false);
      mdatHeader.set([0x6d, 0x64, 0x61, 0x74], 4); // mdat
      expect(iso.push(mdatHeader)).toBe(0);
      const oneMiBChunk = new Uint8Array(MiB);
      for (let i = 0; i < 600; i++) {
        expect(iso.push(oneMiBChunk)).toBe(0);
      }
      const moov = new Uint8Array([
        0, 0, 0, 28, 0x6d, 0x6f, 0x6f, 0x76, 0, 0, 0, 20, 0x73, 0x74, 0x63,
        0x6f, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 24,
      ]);
      expect(iso.push(moov)).toBe(0);
      expect(iso.finish()).toBe(0); // Status::Valid
    } finally {
      iso.free();
    }

    // 3) WAV streaming validator processes >512 MiB (600 MiB) in 1 MiB chunks.
    const wav = new core.WaveValidation();
    try {
      const dataBytes = 600 * MiB;
      const riffSize = 36 + dataBytes;
      const header = new Uint8Array(44);
      const view = new DataView(header.buffer);
      header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      view.setUint32(4, riffSize, true);
      header.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
      header.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); // PCM
      view.setUint16(22, 2, true); // stereo
      view.setUint32(24, 44100, true);
      view.setUint32(28, 176400, true);
      view.setUint16(32, 4, true);
      view.setUint16(34, 16, true);
      header.set([0x64, 0x61, 0x74, 0x61], 36); // data
      view.setUint32(40, dataBytes, true);
      expect(wav.push(header)).toBe(0);
      const oneMiBChunk = new Uint8Array(MiB);
      for (let i = 0; i < 600; i++) {
        expect(wav.push(oneMiBChunk)).toBe(0);
      }
      expect(wav.finish()).toBe(0); // Status::Valid
    } finally {
      wav.free();
    }
  });

  it("inspects header details on large raster Blobs (>32 MiB) without full-file buffering", async () => {
    const png = makeSolidFixturePng(64, 64);
    const padding = new Uint8Array(36 * MiB);
    const largeBlob = new Blob([new Uint8Array(png), padding], {
      type: "image/png",
    });
    const details = await inspectBinaryDetails(largeBlob);
    expect(details.detected).toBe("PNG");
    expect(details.rgba8Bytes).toBe(64 * 64 * 4);
  });

  it("selectively acquires geometry-only thumbnail from a 20 MiB GLB via ETag-pinned Range requests", async () => {
    const fixtures = createFixtureAssets();
    const baseGlb = fixtures.models["fixture.glb"]?.[1];
    if (!baseGlb) throw new Error("missing fixture.glb");
    const largeGlb = makeLargeFixtureGlb(baseGlb, 20 * MiB);
    const etag = '"glb-20mib-v1"';
    let serverBytes = 0;

    const result = await acquireGlbGeometryThumbnail(
      async (start, length, expectedTag) => {
        if (expectedTag && expectedTag !== etag) return null;
        const slice = largeGlb.subarray(start, start + length);
        serverBytes += slice.length;
        return {
          tag: etag,
          total: largeGlb.length,
          body: Buffer.from(slice).toString("base64"),
        };
      },
      new AbortController().signal,
    );

    expect(result.sourceBytes).toBe(largeGlb.length);
    // Fetched bytes must be a tiny fraction of the 20 MiB GLB.
    expect(result.fetchedBytes).toBeLessThan(1 * MiB);
    expect(serverBytes).toBeLessThan(1 * MiB);
    expect(result.blob.size).toBeLessThan(1 * MiB);

    const compactBytes = new Uint8Array(await result.blob.arrayBuffer());
    expect(modelRenderAdmission(compactBytes, "glb", true)).toEqual({
      allowed: true,
    });
    const details = inspectModel(compactBytes, "glb");
    expect(details.meshes).toBeGreaterThan(0);
    expect(details.geometry.triangles).toBeGreaterThan(0);
    expect(details.textures).toBe(0);

    // ETag mismatch mid-transfer must reject safely.
    let callCount = 0;
    await expect(
      acquireGlbGeometryThumbnail(async (start, length) => {
        callCount++;
        const slice = largeGlb.subarray(start, start + length);
        return {
          tag: callCount > 2 ? '"changed-etag"' : etag,
          total: largeGlb.length,
          body: Buffer.from(slice).toString("base64"),
        };
      }, new AbortController().signal),
    ).rejects.toThrow();

    // Geometry budget overflow rejects with RangeError.
    await expect(
      acquireGlbGeometryThumbnail(
        async (start, length) => ({
          tag: etag,
          total: largeGlb.length,
          body: Buffer.from(largeGlb.subarray(start, start + length)).toString(
            "base64",
          ),
        }),
        new AbortController().signal,
        16,
      ),
    ).rejects.toThrow(RangeError);
  });

  it("handles concurrent ThumbnailStore.seed() and queued request() safely without double-counting", async () => {
    const store = createThumbnailStore();
    const key = "99:1:glb:192x112-v1";
    const png1 = new Blob([new Uint8Array(makeSolidFixturePng(192, 112))], {
      type: "image/png",
    });
    const png2 = new Blob([new Uint8Array(makeSolidFixturePng(96, 56))], {
      type: "image/png",
    });

    let resolveQueued!: (blob: Blob) => void;
    let queuedSignal: AbortSignal | undefined;
    store.request(key, (signal) => {
      queuedSignal = signal;
      return new Promise<Blob>((resolve) => {
        resolveQueued = resolve;
      });
    });

    // Let the queued microtask start running before seeding concurrently.
    await Promise.resolve();
    store.seed(key, png1);
    const seededUrl = store.get(key);
    expect(seededUrl).toMatch(/^blob:/);
    expect(queuedSignal?.aborted).toBe(true);

    // Even if the queued promise resolves late, seeded URL must remain intact.
    resolveQueued(png2);
    await store.whenIdle();
    expect(store.get(key)).toBe(seededUrl);
    store.clear();
  });

  it("walks PNG chunks in O(1) memory for sequenceDimensions and enforces font working-memory cap", async () => {
    const png = makeSolidFixturePng(32, 32);
    const dims = await sequenceDimensions(
      new Blob([new Uint8Array(png)], { type: "image/png" }),
      "png",
    );
    expect(dims).toMatchObject({ width: 32, height: 32 });

    // Oversize font (>16 MiB complete-buffer working-memory cap) is rejected safely.
    const hugeFakeFont = new Blob([new Uint8Array(17 * MiB)], {
      type: "font/ttf",
    });
    await expect(inspectFontBlob(hugeFakeFont, "ttf")).rejects.toThrow();
  });

  it("deduplicates repeated/overlapping BufferViews, enforces cumulative compact assembly budget, remaps Meshopt, rejects malformed offsets, and honors cancellation", async () => {
    function buildSyntheticGlb(
      jsonObj: Record<string, unknown>,
      bin: Uint8Array,
    ): Uint8Array {
      const rawJson = new TextEncoder().encode(JSON.stringify(jsonObj));
      const paddedJsonLen = Math.ceil(rawJson.length / 4) * 4;
      const paddedBinLen = Math.ceil(bin.length / 4) * 4;
      const total = 12 + 8 + paddedJsonLen + 8 + paddedBinLen;
      const out = new Uint8Array(total);
      const v = new DataView(out.buffer);
      v.setUint32(0, 0x46546c67, true);
      v.setUint32(4, 2, true);
      v.setUint32(8, total, true);
      v.setUint32(12, paddedJsonLen, true);
      v.setUint32(16, 0x4e4f534a, true);
      out.set(rawJson, 20);
      out.fill(0x20, 20 + rawJson.length, 20 + paddedJsonLen);
      const binPos = 20 + paddedJsonLen;
      v.setUint32(binPos, paddedBinLen, true);
      v.setUint32(binPos + 4, 0x004e4942, true);
      out.set(bin, binPos + 8);
      return out;
    }

    function makeMockRangeFetcher(glb: Uint8Array, etag = '"test-etag"') {
      let calls = 0;
      const fetchRange = async (
        start: number,
        length: number,
        expectedTag: string | null,
      ) => {
        calls++;
        if (expectedTag && expectedTag !== etag) return null;
        return {
          tag: etag,
          total: glb.length,
          body: Buffer.from(glb.subarray(start, start + length)).toString(
            "base64",
          ),
        };
      };
      return { fetchRange, getCalls: () => calls };
    }

    // 1) Repeated & overlapping BufferViews: 200 views sharing the same 64 KiB
    //    geometry slice (naive assembly would allocate 12.8 MiB > budget).
    const binLen = 2 * MiB;
    const sharedBin = new Uint8Array(binLen);
    // Write a valid triangle (3 Vec3 floats = 36 bytes) at offset 1 MiB.
    const triOffset = 1 * MiB;
    const triView = new DataView(sharedBin.buffer, triOffset, 36);
    triView.setFloat32(0, 0, true);
    triView.setFloat32(4, 0, true);
    triView.setFloat32(8, 0, true);
    triView.setFloat32(12, 1, true);
    triView.setFloat32(16, 0, true);
    triView.setFloat32(20, 0, true);
    triView.setFloat32(24, 0, true);
    triView.setFloat32(28, 1, true);
    triView.setFloat32(32, 0, true);

    const repeatedViews = Array.from({ length: 200 }, (_, i) => ({
      buffer: 0,
      byteOffset: triOffset + (i % 2 === 0 ? 0 : 12),
      byteLength: 64 * 1024 - (i % 2 === 0 ? 0 : 12),
    }));
    const repeatedAccessors = repeatedViews.map((_, i) => ({
      bufferView: i,
      componentType: 5126,
      count: 3,
      type: "VEC3",
      min: [0, 0, 0],
      max: [1, 1, 0],
    }));
    const repeatedGlb = buildSyntheticGlb(
      {
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [
          {
            primitives: repeatedAccessors.slice(0, 200).map((_, i) => ({
              attributes: { POSITION: i },
            })),
          },
        ],
        accessors: repeatedAccessors,
        bufferViews: repeatedViews,
        buffers: [{ byteLength: binLen }],
      },
      sharedBin,
    );

    const mockRepeated = makeMockRangeFetcher(repeatedGlb);
    const dedupResult = await acquireGlbGeometryThumbnail(
      mockRepeated.fetchRange,
      new AbortController().signal,
      256 * 1024, // 256 KiB cumulative budget (naive 12.8 MiB would fail!)
    );
    expect(dedupResult.blob.size).toBeLessThanOrEqual(256 * 1024);
    const dedupBytes = new Uint8Array(await dedupResult.blob.arrayBuffer());
    expect(modelRenderAdmission(dedupBytes, "glb", true)).toEqual({
      allowed: true,
    });

    // 2) Oversized compact output (header + JSON + BIN > budget) rejects BEFORE
    //    fetching any BIN ranges.
    const smallBin = new Uint8Array(4096);
    const tightGlb = buildSyntheticGlb(
      {
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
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
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4096 }],
        buffers: [{ byteLength: 4096 }],
      },
      smallBin,
    );
    const mockTight = makeMockRangeFetcher(tightGlb);
    // Budget 4096 allows raw BIN (4096) but NOT header+JSON+BIN (>4096).
    await expect(
      acquireGlbGeometryThumbnail(
        mockTight.fetchRange,
        new AbortController().signal,
        4096,
      ),
    ).rejects.toThrow(RangeError);
    // Only header + 2 chunk headers + JSON chunk were read (4 calls), 0 BIN reads.
    expect(mockTight.getCalls()).toBe(4);

    // 3) Malformed BufferView offset (> binDataLength) rejects before BIN fetch.
    const badOffsetGlb = buildSyntheticGlb(
      {
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
        ],
        bufferViews: [{ buffer: 0, byteOffset: 999_999, byteLength: 36 }],
        buffers: [{ byteLength: 4096 }],
      },
      smallBin,
    );
    const mockBad = makeMockRangeFetcher(badOffsetGlb);
    await expect(
      acquireGlbGeometryThumbnail(
        mockBad.fetchRange,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/range invalid/i);
    expect(mockBad.getCalls()).toBe(4);

    // 4) Meshopt compressed & decoded BufferView remapping.
    const meshoptBin = new Uint8Array(128 * 1024);
    const compressedOffset = 96 * 1024;
    const compressedBytes = new Uint8Array([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    meshoptBin.set(compressedBytes, compressedOffset);
    const meshoptGlb = buildSyntheticGlb(
      {
        asset: { version: "2.0" },
        extensionsUsed: ["EXT_meshopt_compression"],
        extensionsRequired: ["EXT_meshopt_compression"],
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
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
          {
            buffer: 0,
            byteOffset: 64 * 1024,
            byteLength: 36, // decoded: 3 * 12
            byteStride: 12,
            extensions: {
              EXT_meshopt_compression: {
                buffer: 0,
                byteOffset: compressedOffset,
                byteLength: compressedBytes.length,
                byteStride: 12,
                count: 3,
                mode: "ATTRIBUTES",
              },
            },
          },
        ],
        buffers: [{ byteLength: meshoptBin.length }],
      },
      meshoptBin,
    );
    const mockMeshopt = makeMockRangeFetcher(meshoptGlb);
    const meshoptResult = await acquireGlbGeometryThumbnail(
      mockMeshopt.fetchRange,
      new AbortController().signal,
    );
    const meshoptOut = new Uint8Array(await meshoptResult.blob.arrayBuffer());
    expect(modelRenderAdmission(meshoptOut, "glb", true)).toEqual({
      allowed: true,
      meshopt: true,
    });
    // Verify remapped JSON offsets and exact compressed payload bytes.
    const outView = new DataView(meshoptOut.buffer);
    const outJsonLen = outView.getUint32(12, true);
    const outJson = JSON.parse(
      new TextDecoder().decode(meshoptOut.subarray(20, 20 + outJsonLen)),
    ) as {
      buffers: Array<{ byteLength: number }>;
      bufferViews: Array<{
        byteOffset: number;
        byteLength: number;
        extensions: {
          EXT_meshopt_compression: { byteOffset: number; byteLength: number };
        };
      }>;
    };
    const bv0 = outJson.bufferViews[0];
    expect(bv0?.byteOffset).toBe(0);
    expect(bv0?.byteLength).toBe(36);
    expect(outJson.buffers[0]?.byteLength).toBeGreaterThanOrEqual(36);
    const remappedExtOffset =
      bv0?.extensions.EXT_meshopt_compression.byteOffset ?? -1;
    expect(remappedExtOffset).toBe(0);
    const outBinStart = 20 + outJsonLen + 8;
    expect(
      Array.from(
        meshoptOut.subarray(
          outBinStart + remappedExtOffset,
          outBinStart + remappedExtOffset + compressedBytes.length,
        ),
      ),
    ).toEqual(Array.from(compressedBytes));

    // 5) Cancellation aborts cleanly without extra Range requests.
    const abortController = new AbortController();
    let cancelCalls = 0;
    await expect(
      acquireGlbGeometryThumbnail(async (start, length) => {
        cancelCalls++;
        if (cancelCalls === 2) abortController.abort();
        return {
          tag: '"cancel-etag"',
          total: repeatedGlb.length,
          body: Buffer.from(
            repeatedGlb.subarray(start, start + length),
          ).toString("base64"),
        };
      }, abortController.signal),
    ).rejects.toThrow();
    expect(cancelCalls).toBe(2);
  });
});
