import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assetTrust,
  hasStreamValidatedRaster,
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
});
