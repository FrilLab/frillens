import { afterEach, describe, expect, it, vi } from "vitest";
import {
  needsPreviewVerification,
  withinAutomaticPreviewLimit,
} from "../lib/assets/asset-trust";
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

describe("Final Product Integration", () => {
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

  it("keeps > 5 MiB streamable raster images eligible for streaming preview verification", () => {
    const png8MiB = makeAsset({
      name: "hero.png",
      format: "png",
      observedSize: 8 * 1024 * 1024,
    });
    expect(withinAutomaticPreviewLimit(png8MiB)).toBe(false);
    expect(needsPreviewVerification(png8MiB)).toBe(true);
  });

  it("maps RasterStreamValidation results accurately without marking invalid or limit as verified", () => {
    const base = makeAsset({ observedSize: 8 * 1024 * 1024 });

    const valid = applyLargeRasterResult(base, {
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
    expect(valid.formatConfidence).toBe("confirmed");
    expect(valid.dimensions).toEqual({ width: 4096, height: 2048 });
    expect(valid.size).toBe(8_388_608);

    const limit = applyLargeRasterResult(base, {
      status: "limit",
      bytes: 20_000_000,
      width: 16000,
      height: 16000,
      frames: 1,
      bitDepth: 8,
      alpha: true,
      decodedBytesEstimate: 16000 * 16000 * 4,
    });
    expect(limit.status).toBe("size_limit_exceeded");
    expect(limit.diagnostic?.reason).toBe("size_limit");

    const invalid = applyLargeRasterResult(base, {
      status: "invalid",
      bytes: 64,
      width: 0,
      height: 0,
      frames: 0,
      bitDepth: 0,
      alpha: null,
      decodedBytesEstimate: 0,
    });
    expect(invalid.status).toBe("rendering_failed");
    expect(invalid.formatConfidence).toBe("inferred");
    expect(invalid.diagnostic?.reason).toBe("signature_mismatch");
  });

  it("routes small rasters to complete readComplete in verifyObservedAssetPreview", async () => {
    const small = makeAsset({ observedSize: 64 * 1024 });
    const readComplete = vi.fn().mockResolvedValue(new Blob());
    const applyUpdate = vi.fn();
    const attempts = new Set<number>();

    await verifyObservedAssetPreview({
      asset: small,
      scanned: true,
      activeOrigin: "https://example.com",
      observed: { url: "https://example.com/small.png", dom: true },
      attempts,
      readComplete,
      applyUpdate,
    });

    expect(readComplete).toHaveBeenCalledTimes(1);
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it("resolves same-origin external .gltf dependencies into a derived render blob and blocks cross-origin", async () => {
    const gltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "mesh.bin", byteLength: 4 }],
      images: [{ uri: "https://evil.example/tex.png" }],
    };
    const originalBlob = new Blob([JSON.stringify(gltf)], {
      type: "model/gltf+json",
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url === "https://example.com/models/mesh.bin") {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-length": "4" },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

    // Cross-origin image cannot be fetched; because one dependency is missing,
    // bundleObservedGltfDependencies returns ok=false and preserves originalBlob.
    const blockedResult = await resolveQuickGltfRenderBlob(
      originalBlob,
      "https://example.com/models/scene.gltf",
      "https://example.com",
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(blockedResult).toBe(originalBlob);

    // Same-origin-only glTF resolves cleanly into a derived self-contained Blob.
    const sameOriginGltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "mesh.bin", byteLength: 4 }],
    };
    const sameOriginBlob = new Blob([JSON.stringify(sameOriginGltf)], {
      type: "model/gltf+json",
    });
    const derived = await resolveQuickGltfRenderBlob(
      sameOriginBlob,
      "https://example.com/models/scene.gltf",
      "https://example.com",
    );
    expect(derived).not.toBe(sameOriginBlob);
    const parsed = JSON.parse(await derived.text()) as {
      buffers: Array<{ uri: string }>;
    };
    expect(
      parsed.buffers[0]?.uri.startsWith(
        "data:application/octet-stream;base64,",
      ),
    ).toBe(true);
  });

  it("resolves stream_manifest URLs from sourceIdentity and enriches HLS manifests with protection enforcement", async () => {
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
    expect(base).not.toBeNull();
    expect(base?.protocol).toBe("hls");

    // Encrypted HLS manifest must be blocked at the inspection layer.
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
});
