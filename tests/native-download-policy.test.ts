import { describe, expect, it, vi } from "vitest";
import { assetTrust } from "../lib/assets/asset-trust";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
  canUseNativeDetailPreview,
  requestImageDownload,
} from "../lib/assets/native-download";
import {
  MAX_ASSET_BYTES,
  MAX_MODEL_BYTES,
  MAX_TEXTURE_BUFFER_BYTES,
} from "../lib/assets/resource";
import type { Asset } from "../types/asset";

function makeAsset(overrides: Partial<Asset>): Asset {
  return {
    id: 1,
    name: "asset",
    format: "png",
    category: "image",
    size: 1024,
    sources: ["network"],
    ...overrides,
  };
}

describe("Independent original download policy", () => {
  it("keeps payload safety limits in force across native fallbacks", async () => {
    const download = vi.fn();
    vi.stubGlobal("chrome", { downloads: { download } });
    const url = "https://cdn.example.test/asset.svg";
    const asset = makeAsset({
      category: "vector",
      format: "svg",
      status: "size_limit_exceeded",
      diagnostic: {
        stage: "security_validation",
        status: "size_limit_exceeded",
        reason: "filter_cost_exceeded",
      },
    });
    expect(canPreviewNative(asset)).toBe(false);
    expect(
      canUseNativeDetailPreview(
        { ...asset, status: "source_unavailable" },
        false,
        true,
      ),
    ).toBe(false);
    expect(canDownloadUnverifiedOriginal(asset, url)).toBe(false);
    await expect(requestImageDownload(url, asset)).rejects.toThrow(
      "unavailable",
    );
    expect(download).not.toHaveBeenCalled();
  });

  it("preserves native original eligibility for source byte limits", () => {
    const asset = makeAsset({
      category: "vector",
      format: "svg",
      status: "size_limit_exceeded",
      diagnostic: {
        stage: "xml_parsing",
        status: "size_limit_exceeded",
        reason: "source_bytes_exceeded",
      },
    });
    expect(
      canDownloadUnverifiedOriginal(
        asset,
        "https://cdn.example.test/asset.svg",
      ),
    ).toBe(true);
  });

  it("allows explicit original saving after session exhaustion without native preview or verified trust", async () => {
    const download = vi.fn().mockResolvedValue(99);
    vi.stubGlobal("chrome", { downloads: { download } });
    const asset = makeAsset({
      status: "size_limit_exceeded",
      diagnostic: {
        stage: "decoding",
        status: "size_limit_exceeded",
        reason: "session_budget_exceeded",
      },
    });
    const url = "https://cdn.example.test/image.png";
    expect(assetTrust(asset)).toBe("unverified");
    expect(canPreviewNative(asset)).toBe(false);
    expect(canUseNativeDetailPreview(asset, false, true)).toBe(false);
    expect(canDownloadUnverifiedOriginal(asset, url)).toBe(true);
    expect(
      canDownloadUnverifiedOriginal(asset, url.replace(".png", ".exe")),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(
        { ...asset, validationStage: "invalid" },
        url,
      ),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(
        { ...asset, originalDownloadState: "restricted" },
        url,
      ),
    ).toBe(false);
    await expect(requestImageDownload(url, asset)).resolves.toBe(99);
    expect(download).toHaveBeenCalledOnce();
  });

  it.each([
    ["decoding", "raster_dimensions_exceeded"],
    ["xml_parsing", "element_count_exceeded"],
    ["security_validation", "filter_cost_exceeded"],
    ["security_validation", "session_budget_exceeded"],
  ] as const)("does not exempt payload limits at %s: %s", (stage, reason) => {
    const asset = makeAsset({
      status: "size_limit_exceeded",
      diagnostic: { stage, status: "size_limit_exceeded", reason },
    });
    expect(canPreviewNative(asset)).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(asset, "https://cdn.example.test/a.png"),
    ).toBe(false);
  });

  it("allows observed HTTP(S) large images, models, textures, and fonts with matching extensions", () => {
    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "png",
          category: "image",
          size: MAX_ASSET_BYTES * 3,
          status: "size_limit_exceeded",
        }),
        "https://cdn.example.test/textures/hero-8k.png",
      ),
    ).toBe(true);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "glb",
          category: "model",
          size: MAX_MODEL_BYTES * 2,
          status: "size_limit_exceeded",
        }),
        "https://cdn.example.test/models/AnisotropyBarnLamp.glb",
      ),
    ).toBe(true);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "hdr",
          category: "image",
          size: 1_594_958,
          status: "source_unavailable",
        }),
        "https://cdn.example.test/env/Cannon_Exterior.hdr",
      ),
    ).toBe(true);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "ktx2",
          category: "image",
          size: MAX_TEXTURE_BUFFER_BYTES + 100,
        }),
        "https://cdn.example.test/tex/albedo.ktx2",
      ),
    ).toBe(true);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "woff2",
          category: "font",
          size: MAX_ASSET_BYTES + 100,
        }),
        "https://cdn.example.test/fonts/inter.woff2",
      ),
    ).toBe(true);
  });

  it("rejects mismatched extensions, unsafe, protected, blob, and restricted assets", () => {
    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({ format: "hdr", category: "image", size: 1000 }),
        "https://cdn.example.test/env/Cannon_Exterior.exe",
      ),
    ).toBe(false);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({ format: "glb", category: "model", size: 1000 }),
        "blob:https://example.test/abc",
      ),
    ).toBe(false);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "hdr",
          category: "image",
          diagnostic: {
            stage: "security_validation",
            status: "export_restricted",
            reason: "signature_mismatch",
          },
        }),
        "https://cdn.example.test/env/bad.hdr",
      ),
    ).toBe(false);

    expect(
      canDownloadUnverifiedOriginal(
        makeAsset({
          format: "mp4",
          category: "video",
          mediaStatus: "protected",
        }),
        "https://cdn.example.test/video.mp4",
      ),
    ).toBe(false);
  });

  it("rejects unsafe ordinary images before invoking Chrome downloads", async () => {
    const download = vi.fn().mockResolvedValue(99);
    vi.stubGlobal("chrome", { downloads: { download } });
    const url = "https://cdn.example.test/bad.png";
    const asset = makeAsset({
      status: "rendering_failed",
      diagnostic: {
        stage: "security_validation",
        status: "rendering_failed",
        reason: "signature_mismatch",
      },
    });
    expect(canDownloadUnverifiedOriginal(asset, url)).toBe(false);
    await expect(requestImageDownload(url, asset)).rejects.toThrow(
      "unavailable",
    );
    expect(download).not.toHaveBeenCalled();
  });

  it("fails closed when runtime callers omit asset evidence", async () => {
    const download = vi.fn();
    vi.stubGlobal("chrome", { downloads: { download } });
    await expect(
      requestImageDownload(
        "https://example.test/file.png",
        undefined as unknown as Asset,
      ),
    ).rejects.toThrow("unavailable");
    expect(download).not.toHaveBeenCalled();
  });

  it("rejects retired media URL aliases even with image metadata", async () => {
    const download = vi.fn().mockResolvedValue(99);
    vi.stubGlobal("chrome", { downloads: { download } });
    const asset = makeAsset({});
    for (const extension of ["MP4", "m3u8", "mpd", "opus", "aif", "avi"]) {
      const url = `https://cdn.example.test/file.${extension}?source=image.png`;
      expect(canDownloadUnverifiedOriginal(asset, url)).toBe(false);
      await expect(requestImageDownload(url, asset)).rejects.toThrow(
        "unavailable",
      );
    }
    expect(download).not.toHaveBeenCalled();
  });

  it("preserves original .hdr filename without converting to .png or .download", async () => {
    const download = vi.fn().mockResolvedValue(99);
    vi.stubGlobal("chrome", { downloads: { download } });
    const hdr = makeAsset({
      name: "Cannon_Exterior.hdr",
      format: "hdr",
      category: "image",
      size: 1_594_958,
      status: "source_unavailable",
    });
    const id = await requestImageDownload(
      "https://cdn.example.test/env/Cannon_Exterior.hdr",
      hdr,
    );
    expect(id).toBe(99);
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://cdn.example.test/env/Cannon_Exterior.hdr",
        filename: "Cannon_Exterior.hdr",
        conflictAction: "uniquify",
      }),
    );
  });
});
