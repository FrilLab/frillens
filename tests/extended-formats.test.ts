import { describe, expect, it } from "vitest";
import { assetTrust } from "../lib/assets/asset-trust";
import { classifyAssetMimeType } from "../lib/assets/classify";
import { parseDomSnapshot } from "../lib/assets/dom";
import { classifyExtendedExtension } from "../lib/assets/extended-formats";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
} from "../lib/assets/native-download";
import type { Asset } from "../types/asset";

describe("extended download-only formats", () => {
  it("classifies common image, video and audio extensions and MIME types", () => {
    expect(classifyAssetMimeType("image/heic")?.format).toBe("heic");
    expect(classifyExtendedExtension("AVI")?.format).toBe("avi");
    expect(classifyExtendedExtension("wmv")?.format).toBe("wmv");
    expect(classifyAssetMimeType("video/x-matroska")?.format).toBe("mkv");
    expect(classifyExtendedExtension("aif")?.format).toBe("aiff");
    expect(classifyExtendedExtension("exe")).toBeNull();
    expect(
      parseDomSnapshot({
        media: [{ url: "https://example.test/movie.avi", category: "video" }],
      }).media?.[0]?.format,
    ).toBe("avi");
  });

  it("keeps retired media unverified and blocks original downloads", () => {
    const asset: Asset = {
      id: 1,
      name: "movie.avi",
      format: "avi",
      category: "video",
      size: null,
      sources: ["dom"],
      status: "ready",
      formatConfidence: "confirmed",
    };
    const url = "https://example.test/movie.avi";
    expect(assetTrust(asset)).toBe("unverified");
    expect(canPreviewNative(asset)).toBe(false);
    expect(canDownloadUnverifiedOriginal(asset, url)).toBe(false);
    expect(
      canDownloadUnverifiedOriginal({ ...asset, category: "image" }, url),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(asset, "https://example.test/movie.exe"),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal(
        { ...asset, mediaStatus: "protected" },
        url,
      ),
    ).toBe(false);
    expect(
      canDownloadUnverifiedOriginal({ ...asset, status: "invalid_svg" }, url),
    ).toBe(false);
  });
});
