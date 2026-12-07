import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assetTrust,
  hasStreamValidatedRaster,
  needsPreviewVerification,
  withinAutomaticPreviewLimit,
} from "../lib/assets/asset-trust";
import { mergeObservedMediaAsset } from "../lib/assets/dom";
import {
  applyLargeRasterResult,
  verifyObservedAssetPreview,
} from "../lib/assets/large-raster";
import { resolveQuickGltfRenderBlob } from "../lib/assets/quick-gltf";
import {
  MAX_TEXTURE_BUFFER_BYTES,
  maxBytesForFormat,
} from "../lib/assets/resource";
import {
  buildBaseVideoAsset,
  inspectVideoAssetManifest,
  resolveAssetVideoUrl,
} from "../lib/video/adapters/quick-video-manifest";
import { LiveStreamRecorder } from "../lib/video/download/live-recorder";
import {
  fetchSegmentBytes,
  fetchSegmentsOrdered,
  hasOwnedSegmentBacking,
} from "../lib/video/processing/segment-fetcher";
import { fetchBoundedManifestText } from "../lib/video/protocols/manifest-fetcher";
import {
  assertMediaDownloadAllowed,
  DEFAULT_VIDEO_BUDGET,
} from "../lib/video/security/media-policy";
import { createStreamingMediaSink } from "../lib/video/storage/streaming-file-writer";
import { createTemporaryMediaStore } from "../lib/video/storage/temporary-media-store";
import {
  createStreamingFmp4Muxer,
  createStreamingTsMuxer,
} from "../lib/video/workers/video-worker-client";
import type { Asset } from "../types/asset";

function makeAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 1,
    name: "sample.png",
    category: "image",
    format: "png",
    size: null,
    readable: true,
    sources: ["dom"],
    ...overrides,
  };
}

function streamFromChunks(
  chunks: Uint8Array[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[i++]!);
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("Final Product Integration & Hardening", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("aligns HDR and KTX2 buffer limits to 16 MiB across resource and trust checks", () => {
    expect(maxBytesForFormat("hdr")).toBe(MAX_TEXTURE_BUFFER_BYTES);
    expect(maxBytesForFormat("ktx2")).toBe(MAX_TEXTURE_BUFFER_BYTES);
    const hdr10MiB = makeAsset({
      name: "env.hdr",
      format: "hdr",
      observedSize: 10 * 1024 * 1024,
    });
    expect(withinAutomaticPreviewLimit(hdr10MiB)).toBe(true);
    expect(needsPreviewVerification(hdr10MiB)).toBe(true);
  });

  it("enforces bounded streaming manifest acquisition for unknown and false Content-Length", async () => {
    let cancelledUnknown = false;
    const chunk = new Uint8Array(1024).fill(0x41);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        streamFromChunks([chunk, chunk, chunk, chunk], () => {
          cancelledUnknown = true;
        }),
        { status: 200 },
      ),
    );

    await expect(
      fetchBoundedManifestText("https://cdn.example.com/big.m3u8", {
        maxBytes: 2048,
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_QUOTA_EXCEEDED",
      detail: "manifest_budget_exceeded",
    });
    expect(cancelledUnknown).toBe(true);

    // False Content-Length claiming 10 bytes while streaming 3 KiB
    let cancelledFalseLen = false;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        streamFromChunks([chunk, chunk, chunk, chunk], () => {
          cancelledFalseLen = true;
        }),
        { status: 200, headers: { "content-length": "10" } },
      ),
    );
    await expect(
      fetchBoundedManifestText("https://cdn.example.com/lied.m3u8", {
        maxBytes: 2048,
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_QUOTA_EXCEEDED",
      detail: "manifest_budget_exceeded",
    });
    expect(cancelledFalseLen).toBe(true);
  });

  it("enforces segment memory budgets, HTTP 206 Content-Range validation, and bounded HTTP 200 range fallback", async () => {
    // 1. Oversized segment cancelled mid-stream
    let segCancelled = false;
    const bigChunk = new Uint8Array(1024).fill(7);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        streamFromChunks([bigChunk, bigChunk, bigChunk, bigChunk], () => {
          segCancelled = true;
        }),
        { status: 200 },
      ),
    );
    await expect(
      fetchSegmentBytes("https://cdn.example.com/seg.ts", undefined, {
        maxSegmentBytes: 1500,
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_QUOTA_EXCEEDED" });
    expect(segCancelled).toBe(true);

    // 2. Invalid Content-Range on HTTP 206 rejected
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { "content-range": "bytes 0-99/100" },
      }),
    );
    await expect(
      fetchSegmentBytes(
        "https://cdn.example.com/seg.m4s",
        { start: 0, end: 3 },
        { maxRetries: 0 },
      ),
    ).rejects.toMatchObject({
      code: "INVALID_MEDIA",
      detail: "invalid_content_range",
    });

    // 3. Server ignores Range (returns HTTP 200): bounded slice cancels remainder immediately
    let remainderCancelled = false;
    const c1 = new Uint8Array([10, 11, 12, 13, 14, 15]);
    const c2 = new Uint8Array(4096).fill(99);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        streamFromChunks([c1, c2, c2], () => {
          remainderCancelled = true;
        }),
        { status: 200 },
      ),
    );
    const sliced = await fetchSegmentBytes(
      "https://cdn.example.com/seg.m4s",
      { start: 2, end: 4 },
      { maxSegmentBytes: 1024, maxRetries: 0 },
    );
    expect([...sliced]).toEqual([12, 13, 14]);
    expect(remainderCancelled).toBe(true);
  });

  it("preserves accurate nonzero monotonic byte progress even when Worker transfer detaches ArrayBuffer", async () => {
    const segA = new Uint8Array(512).fill(1);
    const segB = new Uint8Array(768).fill(2);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(segA, { status: 200 }))
      .mockResolvedValueOnce(new Response(segB, { status: 200 }));

    const reported: number[] = [];
    const result = await fetchSegmentsOrdered(
      [
        {
          index: 0,
          sequenceNumber: 0,
          url: "https://cdn.example.com/s0.ts",
          duration: 2,
        },
        {
          index: 1,
          sequenceNumber: 1,
          url: "https://cdn.example.com/s1.ts",
          duration: 2,
        },
      ],
      async (_seg, bytes) => {
        // Simulate real Worker postMessage transfer that detaches bytes.buffer!
        const cloned = structuredClone(bytes, { transfer: [bytes.buffer] });
        expect(bytes.byteLength).toBe(0);
        expect(cloned.byteLength).toBeGreaterThan(0);
      },
      {
        onProgress: (p) => reported.push(p.downloadedBytes),
      },
    );

    expect(reported).toEqual([512, 1280]);
    expect(result.downloadedBytes).toBe(1280);
    expect(result.completedSegments).toBe(2);
  });

  it("streams > 2 GiB directly to a user-selected FileSystemFileHandle with O(1) memory and no arbitrary cap", async () => {
    let writtenBytes = 0;
    let closed = false;
    let aborted = false;
    const mockHandle = {
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => {
          writtenBytes += chunk.byteLength;
        },
        close: async () => {
          closed = true;
        },
        abort: async () => {
          aborted = true;
        },
      }),
    } as unknown as FileSystemFileHandle;

    const sink = await createStreamingMediaSink({
      jobId: "job-large-direct",
      filename: "recording.mp4",
      fileHandle: mockHandle,
    });

    // Reuse a single 1 MiB chunk 2,560 times = 2.5 GiB logical output in O(1) memory!
    const oneMiB = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 2560; i++) {
      await sink.write(oneMiB);
    }
    const targetBytes = 2560 * 1024 * 1024;
    expect(sink.getBytesWritten()).toBe(targetBytes);
    expect(writtenBytes).toBe(targetBytes);

    // Direct file destination commits to disk and returns null (no complete-video Blob allocation).
    const blob = await sink.commit("video/mp4");
    expect(blob).toBeNull();
    expect(closed).toBe(true);
    expect(aborted).toBe(false);

    // Verify QuotaExceededError propagation on direct file write.
    const quotaHandle = {
      createWritable: async () => ({
        write: async () => {
          throw new DOMException("disk full", "QuotaExceededError");
        },
        close: async () => {},
        abort: async () => {
          aborted = true;
        },
      }),
    } as unknown as FileSystemFileHandle;
    const quotaSink = await createStreamingMediaSink({
      jobId: "job-quota",
      filename: "full.mp4",
      fileHandle: quotaHandle,
    });
    await expect(quotaSink.write(new Uint8Array(64))).rejects.toMatchObject({
      code: "STORAGE_QUOTA_EXCEEDED",
      detail: "disk_quota_exceeded",
    });
    await quotaSink.abort();
    expect(aborted).toBe(true);
  });

  it("enforces strict working-memory fallback budget in createTemporaryMediaStore when OPFS is unavailable", async () => {
    const store = await createTemporaryMediaStore("job-mem", "out.mp4");
    expect(store.backing).toBe("memory");
    expect(store.maxBytes).toBe(DEFAULT_VIDEO_BUDGET.maxInMemoryBufferBytes);
    await expect(
      store.write(new Uint8Array(store.maxBytes + 1)),
    ).rejects.toMatchObject({
      code: "STORAGE_QUOTA_EXCEEDED",
      detail: "memory_fallback_budget_exceeded",
    });
    await store.dispose();
  });

  it("keeps > 5 MiB streamable raster images eligible for streaming preview verification and maps results accurately", () => {
    const png8MiB = makeAsset({
      name: "hero.png",
      format: "png",
      observedSize: 8 * 1024 * 1024,
    });
    expect(withinAutomaticPreviewLimit(png8MiB)).toBe(false);
    expect(needsPreviewVerification(png8MiB)).toBe(true);

    const valid = applyLargeRasterResult(png8MiB, {
      status: "valid",
      bytes: 8_388_608,
      width: 4096,
      height: 2048,
      frames: 1,
      bitDepth: 8,
      alpha: true,
      decodedBytesEstimate: 4096 * 2048 * 4,
    });
    expect(valid.status).toBe("ready");
    expect(valid.formatConfidence).toBe("inferred");
    expect(assetTrust(valid)).toBe("unverified");
    expect(hasStreamValidatedRaster(valid)).toBe(true);
    expect(valid.originalDownloadState).toBe("unverified_allowed");
    expect(
      hasStreamValidatedRaster({ ...valid, status: "rendering_failed" }),
    ).toBe(false);
    expect(valid.dimensions).toEqual({ width: 4096, height: 2048 });
  });

  it("connects verifyObservedAssetPreview to session AbortSignal and routes small rasters to readComplete", async () => {
    const small = makeAsset({ observedSize: 64 * 1024 });
    const readComplete = vi.fn().mockResolvedValue(new Blob());
    const applyUpdate = vi.fn();
    const controller = new AbortController();

    await verifyObservedAssetPreview({
      asset: small,
      scanned: true,
      activeOrigin: "https://example.com",
      observed: { url: "https://example.com/small.png", dom: true },
      attempts: new Set<number>(),
      signal: controller.signal,
      isCurrent: () => true,
      readComplete,
      applyUpdate,
    });

    expect(readComplete).toHaveBeenCalledTimes(1);
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it("only resolves external .gltf dependencies present in the observed-resource inventory", async () => {
    const sameOriginGltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "mesh.bin", byteLength: 4 }],
    };
    const sameOriginBlob = new Blob([JSON.stringify(sameOriginGltf)], {
      type: "model/gltf+json",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-length": "4" },
      }),
    );

    // 1. Unobserved same-origin path MUST NOT be fetched.
    const unobservedResult = await resolveQuickGltfRenderBlob(
      sameOriginBlob,
      "https://example.com/models/scene.gltf",
      "https://example.com",
      new Set(["https://example.com/models/other.bin"]),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(unobservedResult).toBe(sameOriginBlob);

    // 2. Observed same-origin dependency resolves into a derived render-only Blob.
    const observedResult = await resolveQuickGltfRenderBlob(
      sameOriginBlob,
      "https://example.com/models/scene.gltf",
      "https://example.com",
      new Set(["https://example.com/models/mesh.bin"]),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(observedResult).not.toBe(sameOriginBlob);
    const parsed = JSON.parse(await observedResult.text()) as {
      buffers: Array<{ uri: string }>;
    };
    expect(
      parsed.buffers[0]?.uri.startsWith(
        "data:application/octet-stream;base64,",
      ),
    ).toBe(true);
  });

  it("preserves extensionless manifest protocol across the asset adapter", () => {
    for (const format of ["hls", "dash"] as const) {
      const url = "https://cdn.example.com/opaque?quality=hd";
      const asset = mergeObservedMediaAsset(
        makeAsset({
          name: "opaque",
          format: "unknown",
          category: "video",
          readable: false,
        }),
        { url, format, category: "video", status: "stream_manifest" },
        undefined,
      );
      const base = buildBaseVideoAsset({
        asset,
        allAssets: [asset],
        tabId: 7,
        resolveSourceUrl: () => url,
      });
      expect(base?.protocol).toBe(format);
      expect(base?.manifestUrl).toBe(url);
      expect(base?.validationStatus).toBe("unknown");
      expect(asset.readable).toBe(false);
      const protectedAsset = mergeObservedMediaAsset(
        asset,
        { url, format, category: "video", status: "protected" },
        undefined,
      );
      expect(
        buildBaseVideoAsset({
          asset: protectedAsset,
          allAssets: [protectedAsset],
          tabId: 7,
          resolveSourceUrl: () => url,
        })?.protectionStatus,
      ).not.toBe("none");
    }
  });

  it("resolves stream_manifest URLs from sourceIdentity and enforces encryption protection", async () => {
    const hlsAsset = makeAsset({
      id: 42,
      name: "master.m3u8",
      category: "video",
      format: "hls",
      readable: false,
      mediaStatus: "stream_manifest",
    });

    const url = resolveAssetVideoUrl(
      hlsAsset,
      null,
      "media:https://cdn.example.com/live/master.m3u8",
    );
    expect(url).toBe("https://cdn.example.com/live/master.m3u8");

    const base = buildBaseVideoAsset({
      asset: hlsAsset,
      allAssets: [hlsAsset],
      tabId: 7,
      pageUrl: "https://example.com/watch",
      origin: "https://example.com",
      resolveSourceUrl: () => url,
    });
    expect(base?.protocol).toBe("hls");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:4",
          '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"',
          "#EXTINF:4.0,",
          "seg0.ts",
          "#EXT-X-ENDLIST",
        ].join("\n"),
        { status: 200 },
      ),
    );
    const inspected = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
    });
    expect(inspected.protectionStatus).toBe("encrypted_hls");
    expect(inspected.capabilities.canStreamDownload).toBe(false);
    expect(inspected.capabilities.canRecordLive).toBe(false);
    expect(inspected.capabilities.canPreview).toBe(false);
  });

  it("creates and disposes streaming TS and fMP4 muxer worker clients cleanly", async () => {
    const ts = await createStreamingTsMuxer();
    expect(typeof ts.runsInWorker).toBe("boolean");
    ts.dispose();

    const fmp4 = await createStreamingFmp4Muxer();
    expect(typeof fmp4.runsInWorker).toBe("boolean");
    fmp4.dispose();
  });

  it("adaptively reduces concurrency so individually manageable segments (> initial share) succeed", async () => {
    // 16 KiB shared in-flight budget, concurrency 4 -> initial share is 4 KiB.
    // Four 6 KiB segments exceed 4 KiB/slot (24 KiB > 16 KiB) but each is <= 16 KiB!
    const sixKiB = new Uint8Array(6 * 1024).fill(0x55);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        streamFromChunks([sixKiB.subarray(0, 3072), sixKiB.subarray(3072)]),
        { status: 200 },
      );
    });

    const received: number[] = [];
    const result = await fetchSegmentsOrdered(
      [0, 1, 2, 3].map((i) => ({
        index: i,
        sequenceNumber: i,
        url: `https://cdn.example.com/big_${i}.ts`,
        duration: 2,
      })),
      async (_seg, bytes) => {
        received.push(bytes.byteLength);
      },
      {
        concurrency: 4,
        maxInFlightBytes: 16 * 1024,
        maxSegmentBytes: 16 * 1024,
        maxRetries: 0,
      },
    );

    expect(received).toEqual([6144, 6144, 6144, 6144]);
    expect(result.downloadedBytes).toBe(24 * 1024);
    expect(result.completedSegments).toBe(4);
  });

  it("releases every batch reservation after callback failure or cancellation", async () => {
    const size = 6 * 1024 * 1024;
    const segments = [0, 1].map((i) => ({
      index: i,
      sequenceNumber: i,
      url: `https://cdn.example.com/recovery_${i}.ts`,
      duration: 2,
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(new Uint8Array(size));
    });
    await expect(
      fetchSegmentsOrdered(
        segments,
        async () => {
          throw new Error("worker_failed");
        },
        { concurrency: 2, maxRetries: 0 },
      ),
    ).rejects.toThrow("worker_failed");

    const controller = new AbortController();
    await expect(
      fetchSegmentsOrdered(
        segments,
        async () => {
          controller.abort(new Error("cancelled"));
        },
        { concurrency: 2, maxRetries: 0, signal: controller.signal },
      ),
    ).rejects.toThrow("cancelled");

    const result = await fetchSegmentsOrdered(segments, async () => {}, {
      concurrency: 2,
      maxRetries: 0,
    });
    expect(result.downloadedBytes).toBe(size * 2);
  });

  it("acquires a multi-chunk segment larger than half its working budget", async () => {
    const chunk = new Uint8Array(5 * 1024).fill(7);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(streamFromChunks([chunk, chunk]));
    });
    const result = await fetchSegmentsOrdered(
      [
        {
          index: 0,
          sequenceNumber: 0,
          url: "https://cdn.example.com/multi.ts",
          duration: 2,
        },
      ],
      async (_seg, bytes) => {
        expect(bytes.byteLength).toBe(10 * 1024);
        expect(bytes.every((byte) => byte === 7)).toBe(true);
        expect(hasOwnedSegmentBacking(bytes)).toBe(true);
        const cloned = structuredClone(bytes, { transfer: [bytes.buffer] });
        expect(bytes.byteLength).toBe(0);
        expect(cloned.byteLength).toBe(10 * 1024);
      },
      { concurrency: 1, maxInFlightBytes: 16 * 1024, maxRetries: 0 },
    );
    expect(result.downloadedBytes).toBe(10 * 1024);
  });

  it("queues competing batches and cancels a waiting job without blocking its successor", async () => {
    const segments = [
      {
        index: 0,
        sequenceNumber: 0,
        url: "https://cdn.example.com/queued.ts",
        duration: 2,
      },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(new Uint8Array(1024));
    });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = fetchSegmentsOrdered(segments, async () => {
      entered();
      await held;
    });
    await firstEntered;
    const controller = new AbortController();
    const cancelled = fetchSegmentsOrdered(segments, async () => {}, {
      signal: controller.signal,
    });
    const rejection = expect(cancelled).rejects.toThrow("queued_cancel");
    const next = vi.fn().mockResolvedValue(undefined);
    const successor = fetchSegmentsOrdered(segments, next);
    try {
      controller.abort(new Error("queued_cancel"));
      await rejection;
      expect(next).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await first;
    await successor;
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("rechecks changing observed origins and fails closed after authorization is revoked", () => {
    const origins = new Set(["https://app.example.com"]);
    const policy = {
      isOriginAuthorized: (origin: string) => origins.has(origin),
    };
    const url = "https://cdn.example.com/seg.ts";
    expect(assertMediaDownloadAllowed(url, "none", undefined, policy).ok).toBe(
      false,
    );
    origins.add("https://cdn.example.com");
    expect(assertMediaDownloadAllowed(url, "none", undefined, policy).ok).toBe(
      true,
    );
    origins.clear();
    expect(assertMediaDownloadAllowed(url, "none", undefined, policy).ok).toBe(
      false,
    );
  });

  it("rejects known insufficient OPFS quota instead of converting it to unlimited or memory fallback", async () => {
    const origStorage = navigator.storage;
    const mockDir = {
      getDirectoryHandle: vi.fn().mockResolvedValue({
        getFileHandle: vi.fn(),
        removeEntry: vi.fn(),
      }),
    };
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: {
        getDirectory: vi.fn().mockResolvedValue(mockDir),
        estimate: vi.fn().mockResolvedValue({
          quota: 10 * 1024 * 1024,
          usage: 9 * 1024 * 1024,
        }),
      },
    });
    try {
      await expect(
        createTemporaryMediaStore("job-low-quota", "out.mp4"),
      ).rejects.toMatchObject({ code: "STORAGE_QUOTA_EXCEEDED" });
    } finally {
      Object.defineProperty(navigator, "storage", {
        configurable: true,
        value: origStorage,
      });
    }
  });

  it("distinguishes LiveStreamRecorder Cancel from Stop, resolves master live playlists, and cleans up on error", async () => {
    const liveAsset = {
      id: "live-1",
      tabId: 1,
      title: "live",
      filename: "live.mp4",
      protocol: "hls" as const,
      container: "ts" as const,
      manifestUrl: "https://cdn.example.com/live/master.m3u8",
      isLive: true,
      protectionStatus: "none" as const,
      validationStatus: "unknown" as const,
      thumbnailStatus: "idle" as const,
      observedSegmentCount: 0,
      variants: [],
      audioTracks: [],
      subtitleTracks: [],
      metadata: {},
      capabilities: {
        canDiscover: true,
        canInspectMetadata: true,
        canPreview: true,
        canDirectDownload: false,
        canStreamDownload: false,
        canMux: true,
        canExtractAudio: false,
        canExtractFrames: false,
        canRecordLive: true,
        canTranscode: false,
      },
      linkedAssetIds: [1],
      discoveredAt: Date.now(),
      updatedAt: Date.now(),
    };

    // Master playlist pointing to an encrypted child playlist must be blocked & abort cleanly
    let writerAborted = false;
    const mockFileHandle = {
      createWritable: async () => ({
        write: async () => {},
        close: async () => {},
        abort: async () => {
          writerAborted = true;
        },
      }),
    } as unknown as FileSystemFileHandle;

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x240",
            "/live/variant.m3u8",
          ].join("\n"),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-TARGETDURATION:2",
            '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"',
            "#EXTINF:2.0,",
            "/live/seg0.ts",
          ].join("\n"),
          { status: 200 },
        ),
      );

    const recorder = new LiveStreamRecorder(liveAsset, {
      fileHandle: mockFileHandle,
    });
    await expect(
      recorder.start("https://cdn.example.com/live/master.m3u8"),
    ).rejects.toMatchObject({ code: "PROTECTED_MEDIA" });
    expect(writerAborted).toBe(true);
    expect(recorder.getState().status).toBe("interrupted");
  });

  it("enforces production private-network restrictions unconditionally", () => {
    const res = assertMediaDownloadAllowed(
      "http://127.0.0.1:8080/master.m3u8",
      "none",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("PERMISSION_DENIED");
    }
  });

  it("enforces document-scoped authorizedOrigins while allowing legitimate observed CDN origins", () => {
    const policy = {
      authorizedOrigins: new Set([
        "https://app.example.com",
        "https://cdn.example.com",
      ]),
    };
    const allowed = assertMediaDownloadAllowed(
      "https://cdn.example.com/hls/seg0.ts",
      "none",
      "https://app.example.com/watch",
      policy,
    );
    expect(allowed.ok).toBe(true);

    const unauthorized = assertMediaDownloadAllowed(
      "https://evil-injected.example/seg0.ts",
      "none",
      "https://app.example.com/watch",
      policy,
    );
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) {
      expect(unauthorized.error.code).toBe("PERMISSION_DENIED");
      expect(unauthorized.error.detail).toBe("unauthorized_media_origin");
    }
  });

  it("refuses to silently substitute a missing selected live variant during LiveStreamRecorder.start", async () => {
    const liveAsset = {
      id: "live-2",
      tabId: 1,
      title: "live",
      filename: "live.mp4",
      protocol: "hls" as const,
      container: "ts" as const,
      manifestUrl: "https://cdn.example.com/live/master.m3u8",
      isLive: true,
      protectionStatus: "none" as const,
      validationStatus: "unknown" as const,
      thumbnailStatus: "idle" as const,
      observedSegmentCount: 0,
      variants: [],
      audioTracks: [],
      subtitleTracks: [],
      metadata: {},
      capabilities: {
        canDiscover: true,
        canInspectMetadata: true,
        canPreview: true,
        canDirectDownload: false,
        canStreamDownload: false,
        canMux: true,
        canExtractAudio: false,
        canExtractFrames: false,
        canRecordLive: true,
        canTranscode: false,
      },
      linkedAssetIds: [2],
      discoveredAt: Date.now(),
      updatedAt: Date.now(),
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x240",
          "/live/240p.m3u8",
        ].join("\n"),
        { status: 200 },
      ),
    );

    const recorder = new LiveStreamRecorder(liveAsset);
    await expect(
      recorder.start(
        "https://cdn.example.com/live/master.m3u8",
        "https://cdn.example.com/live/1080p.m3u8",
      ),
    ).rejects.toMatchObject({
      code: "SOURCE_EXPIRED",
      detail: "selected_live_variant_unavailable",
    });
    expect(recorder.getState().status).toBe("failed");
  });

  it("aborts and cleans up StreamingMediaSink cleanly when commit/close fails", async () => {
    let abortCalls = 0;
    const failingHandle = {
      createWritable: async () => ({
        write: async () => {},
        close: async () => {
          throw new Error("disk_io_commit_failed");
        },
        abort: async () => {
          abortCalls++;
        },
      }),
    } as unknown as FileSystemFileHandle;

    const sink = await createStreamingMediaSink({
      jobId: "job-commit-fail",
      filename: "fail.mp4",
      fileHandle: failingHandle,
    });
    await sink.write(new Uint8Array([1, 2, 3, 4]));
    await expect(sink.commit("video/mp4")).rejects.toThrow(
      "disk_io_commit_failed",
    );
    expect(abortCalls).toBe(1);
    // Repeated abort/cleanup calls must remain idempotent
    await sink.abort();
    await sink.cleanup?.();
    expect(abortCalls).toBe(1);
  });
});
