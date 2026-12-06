import { describe, expect, it } from "vitest";
import { inspectTexture } from "../lib/assets/texture";
import {
  decodeHdrPreview,
  fitBoundedDimensions,
  parseRadianceHeader,
} from "../lib/rendering/hdr-decode";
import { projectTexture, texturePixels } from "../lib/rendering/texture-view";

function buildAdaptiveRleHdr(
  width: number,
  height: number,
  options?: {
    crlf?: boolean;
    orientation?: string;
    mixedRawRow?: number;
    comment?: string;
  },
): Uint8Array<ArrayBuffer> {
  const nl = options?.crlf ? "\r\n" : "\n";
  const orientation = options?.orientation ?? `-Y ${height} +X ${width}`;
  const headerLines = [
    "#?RADIANCE",
    options?.comment ?? "# Synthetic Cannon_Exterior-equivalent fixture",
    "FORMAT=32-bit_rle_rgbe",
    "",
    orientation,
    "",
  ];
  const header = new TextEncoder().encode(headerLines.join(nl));
  const chunks: Uint8Array[] = [header];

  for (let y = 0; y < height; y++) {
    if (options?.mixedRawRow === y) {
      // Uncompressed RGBE scanline including (1,1,1) pixel to ensure no false positive
      const raw = new Uint8Array(width * 4);
      for (let x = 0; x < width; x++) {
        raw[x * 4] = x === 0 ? 1 : 200;
        raw[x * 4 + 1] = x === 0 ? 1 : 100;
        raw[x * 4 + 2] = x === 0 ? 1 : 50;
        raw[x * 4 + 3] = 129;
      }
      chunks.push(raw);
      continue;
    }
    const row: number[] = [2, 2, (width >> 8) & 0xff, width & 0xff];
    const channelValues = [(y * 3) & 0xff, 160, 80, 129];
    for (const val of channelValues) {
      let rem = width;
      while (rem > 0) {
        const run = Math.min(127, rem);
        row.push(128 + run, val);
        rem -= run;
      }
    }
    chunks.push(new Uint8Array(row));
  }

  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe("HDR preview regression and high-resolution downsampling", () => {
  it("inspects and decodes Cannon_Exterior-equivalent 1024x512 adaptive RLE HDR for both thumbnail and detail inspect", async () => {
    const hdrBytes = buildAdaptiveRleHdr(1024, 512);
    const meta = inspectTexture(hdrBytes, "hdr", true);
    expect(meta.format).toBe("hdr");
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(512);
    expect(meta.encoding).toBe("32-bit_rle_rgbe");
    expect(meta.validationStatus).toBe("validated_payload");

    const blob = new Blob([hdrBytes], { type: "image/vnd.radiance" });
    const signal = new AbortController().signal;

    // Thumbnail mode (192x112 bounded downsampling)
    const thumb = await texturePixels(
      blob,
      { width: 192, height: 112 },
      signal,
    );
    expect(thumb.encoding).toBe("hdr");
    expect(thumb.width).toBe(192);
    expect(thumb.height).toBe(96);
    expect(thumb.sourceSize).toEqual({ width: 1024, height: 512 });
    expect(thumb.pixels).toBeInstanceOf(Float32Array);
    expect(thumb.pixels.length).toBe(192 * 96 * 4);

    // Detail inspect mode (full 1024x512 linear HDR for exposure adjustment)
    const detail = await texturePixels(blob, 0, signal);
    expect(detail.width).toBe(1024);
    expect(detail.height).toBe(512);
    expect(detail.sourceSize).toBeUndefined();

    // Exposure adjustment produces brighter tone-mapped LDR output at higher EV
    const lowEv = projectTexture(thumb, "rgb", -2);
    const highEv = projectTexture(thumb, "rgb", 2);
    expect(highEv[1] ?? 0).toBeGreaterThan(lowEv[1] ?? 0);
  });

  it("supports mixed adaptive-RLE/raw scanlines, CRLF headers, and non-default orientations", () => {
    const mixed = buildAdaptiveRleHdr(64, 32, {
      crlf: true,
      orientation: "+Y 32 -X 64",
      mixedRawRow: 5,
    });
    const meta = inspectTexture(mixed, "hdr", true);
    expect(meta.validationStatus).toBe("validated_payload");

    const header = parseRadianceHeader(mixed);
    expect(header.flipX).toBe(true);
    expect(header.flipY).toBe(true);

    const decoded = decodeHdrPreview(mixed, { maxWidth: 64, maxHeight: 32 });
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(32);
    expect(decoded.pixels.length).toBe(64 * 32 * 4);
  });

  it("downsamples 4K HDR (4096x2048, >2M pixels) incrementally into bounded preview buffer", async () => {
    const hdr4k = buildAdaptiveRleHdr(4096, 2048);
    const blob = new Blob([hdr4k], { type: "image/vnd.radiance" });
    const detail = await texturePixels(blob, 0, new AbortController().signal);
    expect(detail.sourceSize).toEqual({ width: 4096, height: 2048 });
    expect(detail.width * detail.height).toBeLessThanOrEqual(2_000_000);
    expect(detail.width).toBeGreaterThan(1000);
  });

  it("rejects malformed RLE packets, truncated scanlines, and invalid dimensions", () => {
    const valid = buildAdaptiveRleHdr(32, 16);
    const truncated = valid.subarray(0, valid.byteLength - 8);
    expect(inspectTexture(truncated, "hdr").validationStatus).toBe("truncated");
    expect(() =>
      decodeHdrPreview(truncated, { maxWidth: 32, maxHeight: 16 }),
    ).toThrow(/truncated/);

    const badRle = new TextEncoder().encode(
      "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 16\n",
    );
    const malformed = new Uint8Array(badRle.length + 6);
    malformed.set(badRle, 0);
    malformed.set([2, 2, 0, 16, 0, 100], badRle.length); // code 0 is invalid
    expect(() =>
      decodeHdrPreview(malformed, { maxWidth: 16, maxHeight: 2 }),
    ).toThrow(/invalid HDR RLE packet/);
  });

  it("fits high-resolution dimensions within pixel and axis bounds", () => {
    const fit = fitBoundedDimensions(8192, 4096, 4096, 4096, 2_000_000);
    expect(fit.width * fit.height).toBeLessThanOrEqual(2_000_000);
    expect(Math.abs(fit.width / fit.height - 2)).toBeLessThan(0.05);
  });
});
