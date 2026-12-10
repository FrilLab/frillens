import { describe, expect, it } from "vitest";
import {
  assetTrust,
  needsPreviewVerification,
} from "../lib/assets/asset-trust";
import { parseDomImage } from "../lib/assets/dom";
import {
  aspectRatio,
  assetMetadata,
  displayAssetSize,
  formatAssetBytes,
  googleLensSearchUrl,
  selectedAssetBytes,
} from "../lib/assets/metadata";
import type { Asset } from "../types/asset";

const asset: Asset = {
  id: 1,
  name: "a.png",
  category: "image",
  format: "png",
  size: null,
  sources: ["dom"],
};

describe("asset metadata", () => {
  it("uses byte units and keeps unknown sizes explicit", () => {
    expect(formatAssetBytes(120)).toBe("120 B");
    expect(formatAssetBytes(1024)).toBe("1 KiB");
    expect(formatAssetBytes(1024 * 1024)).toBe("1 MiB");
    expect(selectedAssetBytes([asset])).toBe("?");
    expect(selectedAssetBytes([{ ...asset, size: 120 }, asset])).toBe(
      "120 B + ?",
    );
    expect(selectedAssetBytes([{ ...asset, size: 120 }])).toBe("120 B");
    expect(displayAssetSize({ ...asset, observedSize: 1024 })).toBe(1024);
    expect(displayAssetSize({ ...asset, size: 120, observedSize: 1024 })).toBe(
      120,
    );
  });

  it("shows model triangles, mesh fallback and known texture dimensions", () => {
    const model: Asset = {
      ...asset,
      category: "model",
      format: "glb",
      size: 57549,
    };
    expect(assetMetadata(model)).toBe("GLB · 56.2 KiB");
    expect(
      assetMetadata({
        ...model,
        advancedMetadata: {
          kind: "model",
          triangles: 1164,
          meshes: 2,
          coverage: "structural",
        },
      }),
    ).toBe("GLB · 1,164 tris · 56.2 KiB");
    expect(
      assetMetadata({
        ...model,
        advancedMetadata: {
          kind: "model",
          triangles: null,
          meshes: 2,
          coverage: "unsupported_extension",
        },
      }),
    ).toBe("GLB · 2 meshes · 56.2 KiB");
    expect(assetMetadata({ ...model, size: null })).toBe("GLB");
    expect(
      assetMetadata({
        ...asset,
        format: "ktx2",
        size: 131072,
        dimensions: { width: 1024, height: 1024 },
      }),
    ).toBe("KTX2 · 1024 × 1024 px · 128 KiB");
  });

  it("distinguishes partial inspection from rendering failure and pending work", () => {
    const model: Asset = {
      ...asset,
      category: "model",
      format: "glb",
      size: 1024,
      status: "ready",
      formatConfidence: "confirmed",
      advancedMetadata: {
        kind: "model",
        triangles: 1,
        meshes: 1,
        coverage: "unsupported_extension",
      },
    };
    expect(assetTrust(model)).toBe("unverified");
    expect(needsPreviewVerification(model)).toBe(false);
    expect(
      assetTrust({
        ...model,
        advancedMetadata: {
          kind: "model",
          triangles: 1,
          meshes: 1,
          coverage: "structural",
        },
        advancedThumbnailStatus: "rendering_failed",
      }),
    ).toBe("unverified");
    expect(
      needsPreviewVerification({
        ...asset,
        category: "model",
        format: "glb",
        size: 6 * 1024 * 1024,
      }),
    ).toBe(true);
    expect(
      needsPreviewVerification({
        ...asset,
        category: "model",
        format: "glb",
        size: 6 * 1024 * 1024,
        advancedThumbnailStatus: "limit",
      }),
    ).toBe(false);
  });

  it("accepts only safe positive integer resource timing sizes", () => {
    const observed = { url: "https://site.test/a.png", source: "dom" };
    expect(
      parseDomImage({ ...observed, observedSize: 120 })?.observedSize,
    ).toBe(120);
    expect(
      parseDomImage({ ...observed, observedSize: 2 * 1024 * 1024 * 1024 })
        ?.observedSize,
    ).toBe(2 * 1024 * 1024 * 1024);
    for (const observedSize of [
      0,
      -1,
      Infinity,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "120",
    ]) {
      expect(
        parseDomImage({ ...observed, observedSize })?.observedSize,
      ).toBeUndefined();
    }
  });
});

describe("asset detail metadata", () => {
  it("reduces pixel dimensions to an exact aspect ratio", () => {
    expect(aspectRatio(632, 497)).toBe("632:497");
    expect(aspectRatio(1920, 1080)).toBe("16:9");
    expect(aspectRatio(36, 36)).toBe("1:1");
    expect(aspectRatio(0, 36)).toBeNull();
  });

  it("uses the image URL instead of its filename for Google Lens", () => {
    const image = "https://cdn.example.com/a3e10.webp";
    const target = googleLensSearchUrl(image);
    if (!target) throw new Error("missing Lens URL");
    const url = new URL(target);
    expect(url.origin).toBe("https://lens.google.com");
    expect(url.pathname).toBe("/uploadbyurl");
    expect(url.searchParams.get("url")).toBe(image);
    expect(url.searchParams.has("q")).toBe(false);
  });

  it.each([
    null,
    "blob:https://example.com/image",
    "data:image/png;base64,AA==",
    "https://user:pass@example.com/image.png",
    "http://localhost:3000/image.png",
    "http://192.168.1.1/image.png",
    "http://[::1]/image.png",
    "https://dev.internal/image.png",
    "http://cdn.example.com/image.png",
    "https://cdn.example.com:8443/image.png",
    "https://cdn.example.com/image.png?w=640&v=2",
    "https://cdn.example.com/image.png?token=private",
    "https://cdn.example.com/image.png?X-Amz-Signature=private",
  ])("keeps local or credential-bearing URLs out of Lens: %s", (source) => {
    expect(googleLensSearchUrl(source)).toBeNull();
  });
});
