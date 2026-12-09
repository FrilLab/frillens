import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesAssetFilter } from "../lib/assets/asset-filter";
import { inspectTexture } from "../lib/assets/texture";
import { classifySemanticTextureRole } from "../lib/assets/texture-classification";
import { inspectExtendedTextureHeader } from "../lib/assets/texture-headers";
import { decodeHdrPreview } from "../lib/rendering/hdr-decode";
import { defaultMaterialMode } from "../lib/rendering/material-preview";
import { texturePixels } from "../lib/rendering/texture-view";
import { assetWorker, ProcessingError } from "../lib/workers/client";
import type { Asset } from "../types/asset";

function buildHdrWith128ByteLiterals(
  width: number,
  height: number,
): Uint8Array<ArrayBuffer> {
  const header = new TextEncoder().encode(
    `#?RADIANCE\n# Made with Adobe Photoshop\nGAMMA=1\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`,
  );
  const chunks: Uint8Array[] = [header];
  for (let y = 0; y < height; y++) {
    chunks.push(new Uint8Array([2, 2, (width >> 8) & 0xff, width & 0xff]));
    for (let ch = 0; ch < 4; ch++) {
      const val = ch === 3 ? 129 : (y * 16 + ch * 32) & 0xff;
      let rem = width;
      while (rem > 0) {
        const lit = Math.min(128, rem);
        const packet = new Uint8Array(1 + lit);
        packet[0] = lit; // includes literal packet code === 128
        packet.fill(val, 1);
        chunks.push(packet);
        rem -= lit;
      }
    }
  }
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

describe("HDR RLE code=128 literal packet regression (Cannon_Exterior.hdr)", () => {
  it("validates and decodes Radiance HDR scanlines containing code === 128 literal runs", () => {
    const bytes = buildHdrWith128ByteLiterals(256, 4);
    const meta = inspectTexture(bytes, "hdr", true);
    expect(meta.format).toBe("hdr");
    expect(meta.width).toBe(256);
    expect(meta.height).toBe(4);
    expect(meta.validationStatus).toBe("validated_payload");

    const decoded = decodeHdrPreview(bytes, { maxWidth: 64, maxHeight: 4 });
    expect(decoded.sourceWidth).toBe(256);
    expect(decoded.sourceHeight).toBe(4);
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(1);
    expect(decoded.pixels.length).toBe(64 * 1 * 4);
    expect(decoded.pixels[3]).toBe(1);
  });

  it("still rejects invalid code === 0 RLE packets", () => {
    const bad = new Uint8Array([
      ...new TextEncoder().encode(
        "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 16\n",
      ),
      2,
      2,
      0,
      16,
      0, // invalid code 0
    ]);
    expect(() => inspectTexture(bad, "hdr", true)).toThrow(
      /invalid HDR RLE packet/,
    );
    expect(() => decodeHdrPreview(bad, { maxWidth: 16, maxHeight: 1 })).toThrow(
      /invalid HDR RLE packet/,
    );
  });
});

describe("HDR Rust/WASM worker routing and no silent fallback", () => {
  const originalWorker = globalThis.Worker;

  afterEach(() => {
    globalThis.Worker = originalWorker;
    vi.restoreAllMocks();
  });

  it("routes HDR preview through assetWorker hdr.preview when Worker is available", async () => {
    globalThis.Worker = class {} as unknown as typeof Worker;
    const pixels = new Float32Array(64 * 1 * 4);
    pixels.fill(1);
    const spy = vi.spyOn(assetWorker, "run").mockResolvedValue({
      status: "valid",
      sourceWidth: 256,
      sourceHeight: 4,
      width: 64,
      height: 1,
      pixels,
    });

    const bytes = buildHdrWith128ByteLiterals(256, 4);
    // Also verify generic application/octet-stream MIME is sniffed as HDR
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    const result = await texturePixels(
      blob,
      { width: 64, height: 64 },
      new AbortController().signal,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "hdr.preview",
        blob,
        targetWidth: 64,
        targetHeight: 1,
      }),
      expect.any(AbortSignal),
    );
    expect(result.encoding).toBe("hdr");
    expect(result.width).toBe(64);
    expect(result.height).toBe(1);
    expect(result.sourceSize).toEqual({ width: 256, height: 4 });
  });

  it("does NOT silently fall back to TS decoder when WASM worker fails", async () => {
    globalThis.Worker = class {} as unknown as typeof Worker;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(assetWorker, "run").mockRejectedValue(
      new ProcessingError("unavailable"),
    );

    const bytes = buildHdrWith128ByteLiterals(256, 4);
    const blob = new Blob([bytes], { type: "image/vnd.radiance" });
    await expect(
      texturePixels(
        blob,
        { width: 64, height: 64 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("unavailable");
    expect(warnSpy).toHaveBeenCalled();
  });
});

describe("Semantic texture classification (textures.com and PBR maps)", () => {
  it("classifies PBR JPEG texture maps on textures.com without false positives", () => {
    expect(
      classifySemanticTextureRole({
        format: "jpeg",
        url: "https://www.textures.com/system/gallery/photos/Wood/114631-Tree-Bark/184303/TreeBark0065_1_download600.jpg",
        contextText:
          "Tropical Mossy Bark - 0.3x0.6 meters - Albedo - 16Bit TIFF - Seamless",
      }),
    ).toBe("base_color");

    expect(
      classifySemanticTextureRole({
        format: "jpeg",
        url: "https://www.textures.com/system/gallery/photos/Wood/114631-Tree-Bark/184305/TreeBark0065_3_download600.jpg",
        contextText:
          "Tropical Mossy Bark - 0.3x0.6 meters - Height - 16Bit TIFF - Seamless",
      }),
    ).toBe("displacement");

    expect(
      classifySemanticTextureRole({
        format: "jpeg",
        url: "https://www.textures.com/system/gallery/photos/Wood/114631-Tree-Bark/184306/TreeBark0065_4_download600.jpg",
        contextText:
          "Tropical Mossy Bark - 0.3x0.6 meters - Normal - 8Bit TIFF - Seamless",
      }),
    ).toBe("normal");

    expect(
      classifySemanticTextureRole({
        format: "jpeg",
        url: "https://www.textures.com/system/gallery/photos/Wood/114631-Tree-Bark/184307/TreeBark0065_5_download600.jpg",
        contextText:
          "Tropical Mossy Bark - 0.3x0.6 meters - Roughness - 8Bit TIFF - Seamless",
      }),
    ).toBe("roughness");

    expect(
      classifySemanticTextureRole({
        format: "jpeg",
        url: "https://www.textures.com/system/gallery/photos/Wood/114631-Tree-Bark/184304/TreeBark0065_2_download600.jpg",
        contextText:
          "Tropical Mossy Bark - 0.3x0.6 meters - Ambient Occlusion - 8Bit TIFF - Seamless",
      }),
    ).toBe("ambient_occlusion");

    // Gallery previews and payment icons must NOT be classified as textures
    expect(
      classifySemanticTextureRole({
        format: "jpeg",
        url: "https://www.textures.com/system/gallery/photos/Wood/114631-Tree-Bark/ps148938/148938_header_small.jpg",
        contextText: "Tropical Mossy Bark - 0.3x0.6 meters gallery 1",
      }),
    ).toBeUndefined();

    expect(
      classifySemanticTextureRole({
        format: "png",
        url: "https://www.textures.com/payment-methods/visa.png",
        contextText: "Visa",
      }),
    ).toBeUndefined();
  });

  it("matches semantic textures in both Image and Texture filters without duplicating records", () => {
    const albedoAsset: Asset = {
      id: 1,
      name: "TreeBark0065_1_download600.jpg",
      format: "jpeg",
      category: "image",
      size: 12000,
      semantic: {
        roles: ["image", "texture_map"],
        textureMapType: "base_color",
        confidence: "high",
        evidence: [],
        isTexture: true,
      },
      sources: ["dom"],
    };
    const ordinaryAsset: Asset = {
      id: 2,
      name: "visa.png",
      format: "png",
      category: "image",
      size: 1200,
      sources: ["dom"],
    };

    expect(matchesAssetFilter(albedoAsset, "image")).toBe(true);
    expect(matchesAssetFilter(albedoAsset, "texture")).toBe(true);
    expect(matchesAssetFilter(ordinaryAsset, "image")).toBe(true);
    expect(matchesAssetFilter(ordinaryAsset, "texture")).toBe(false);
    expect(
      matchesAssetFilter(
        { ...ordinaryAsset, textureRole: "base_color" },
        "texture",
      ),
    ).toBe(false);

    expect(defaultMaterialMode(undefined, undefined, "normal")).toBe("normal");
    expect(defaultMaterialMode(undefined, undefined, "roughness")).toBe(
      "roughness",
    );
    expect(defaultMaterialMode(undefined, undefined, "ambient_occlusion")).toBe(
      "occlusion",
    );
    expect(defaultMaterialMode(undefined, undefined, "packed")).toBe("orm");
  });
});

describe("Extended texture container header inspection (KTX1, DDS, EXR, TGA)", () => {
  it("parses valid KTX1, DDS, OpenEXR, and TGA headers", () => {
    // KTX1
    const ktx = new Uint8Array(64);
    ktx.set([
      0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const ktxView = new DataView(ktx.buffer);
    ktxView.setUint32(12, 0x04030201, true);
    ktxView.setUint32(28, 0x8058, true);
    ktxView.setUint32(36, 512, true);
    ktxView.setUint32(40, 256, true);
    ktxView.setUint32(56, 4, true);
    expect(inspectExtendedTextureHeader(ktx, "ktx")).toEqual({
      format: "ktx",
      width: 512,
      height: 256,
      levels: 4,
      encoding: "glInternalFormat:0x8058",
    });

    // DDS
    const dds = new Uint8Array(128);
    dds.set([0x44, 0x44, 0x53, 0x20]);
    const ddsView = new DataView(dds.buffer);
    ddsView.setUint32(4, 124, true);
    ddsView.setUint32(12, 1024, true);
    ddsView.setUint32(16, 2048, true);
    ddsView.setUint32(28, 8, true);
    dds.set(new TextEncoder().encode("DXT5"), 84);
    expect(inspectExtendedTextureHeader(dds, "dds")).toEqual({
      format: "dds",
      width: 2048,
      height: 1024,
      levels: 8,
      encoding: "DXT5",
    });

    // TGA
    const tga = new Uint8Array(18);
    tga[2] = 2; // uncompressed true-color
    const tgaView = new DataView(tga.buffer);
    tgaView.setUint16(12, 64, true);
    tgaView.setUint16(14, 32, true);
    tga[16] = 32;
    expect(inspectExtendedTextureHeader(tga, "tga")).toEqual({
      format: "tga",
      width: 64,
      height: 32,
      encoding: "32-bit",
    });

    // OpenEXR
    const exr = new Uint8Array(64);
    exr.set([0x76, 0x2f, 0x31, 0x01, 2, 0, 0, 0]);
    const attrName = new TextEncoder().encode("dataWindow\0box2i\0");
    exr.set(attrName, 8);
    const attrOff = 8 + attrName.length;
    const exrView = new DataView(exr.buffer);
    exrView.setInt32(attrOff, 16, true);
    exrView.setInt32(attrOff + 4, 0, true);
    exrView.setInt32(attrOff + 8, 0, true);
    exrView.setInt32(attrOff + 12, 127, true);
    exrView.setInt32(attrOff + 16, 63, true);
    expect(inspectExtendedTextureHeader(exr, "exr")).toEqual({
      format: "exr",
      width: 128,
      height: 64,
      encoding: "openexr",
    });
  });
});
