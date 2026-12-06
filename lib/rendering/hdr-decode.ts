const MAX_HDR_HEADER_BYTES = 4096;
const MAX_HDR_HEADER_LINES = 64;
const MAX_HDR_DIMENSION = 65_536;
const MAX_HDR_PIXELS = 40_000_000;
const MAX_PREVIEW_PIXELS = 2_000_000;

export interface ParsedHdrHeader {
  width: number;
  height: number;
  format: string;
  flipX: boolean;
  flipY: boolean;
  payloadOffset: number;
}

export interface DecodedHdrPreview {
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  pixels: Float32Array;
}

export function parseRadianceHeader(bytes: Uint8Array): ParsedHdrHeader {
  if (bytes.length < 10) {
    throw new Error("invalid HDR header");
  }
  const limit = Math.min(bytes.length, MAX_HDR_HEADER_BYTES);
  const head = new TextDecoder("ascii", { fatal: false }).decode(
    bytes.subarray(0, limit),
  );
  if (!head.startsWith("#?RADIANCE") && !head.startsWith("#?RGBE")) {
    throw new Error("invalid HDR header");
  }

  let pos = 0;
  let lineCount = 0;
  let format = "32-bit_rle_rgbe";

  while (pos < limit) {
    let nl = pos;
    while (nl < limit && bytes[nl] !== 0x0a) nl++;
    if (nl >= limit) {
      throw new Error("incomplete HDR header");
    }
    const lineEnd = nl > pos && bytes[nl - 1] === 0x0d ? nl - 1 : nl;
    const rawLine = new TextDecoder("ascii", { fatal: false }).decode(
      bytes.subarray(pos, lineEnd),
    );
    pos = nl + 1;
    lineCount++;
    if (lineCount > MAX_HDR_HEADER_LINES) {
      throw new Error("HDR header too long");
    }
    if (lineCount === 1) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const formatMatch = /^FORMAT\s*=\s*(\S+)/.exec(trimmed);
    if (formatMatch?.[1]) {
      format = formatMatch[1].replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
      continue;
    }

    const resMatch = /^([-+]Y)\s+(\d+)\s+([-+]X)\s+(\d+)$/.exec(trimmed);
    if (resMatch) {
      const yAxis = resMatch[1];
      const height = Number.parseInt(resMatch[2] ?? "0", 10);
      const xAxis = resMatch[3];
      const width = Number.parseInt(resMatch[4] ?? "0", 10);
      if (
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width > MAX_HDR_DIMENSION ||
        height > MAX_HDR_DIMENSION ||
        width * height > MAX_HDR_PIXELS
      ) {
        throw new Error("invalid HDR dimensions");
      }
      if (format !== "32-bit_rle_rgbe") {
        throw new Error("unsupported HDR encoding");
      }
      return {
        width,
        height,
        format,
        flipY: yAxis === "+Y",
        flipX: xAxis === "-X",
        payloadOffset: pos,
      };
    }
  }
  throw new Error("missing HDR resolution");
}

/**
 * Computes bounded target dimensions that preserve aspect ratio while fitting
 * within `maxWidth`, `maxHeight`, and `maxPixels`.
 */
export function fitBoundedDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth: number,
  maxHeight: number,
  maxPixels = MAX_PREVIEW_PIXELS,
): { width: number; height: number } {
  let scale = Math.min(1, maxWidth / sourceWidth, maxHeight / sourceHeight);
  const scaledPixels = sourceWidth * scale * (sourceHeight * scale);
  if (scaledPixels > maxPixels) {
    scale *= Math.sqrt(maxPixels / scaledPixels);
  }
  return {
    width: Math.max(1, Math.min(sourceWidth, Math.floor(sourceWidth * scale))),
    height: Math.max(
      1,
      Math.min(sourceHeight, Math.floor(sourceHeight * scale)),
    ),
  };
}

/**
 * Incremental scanline RGBE decoder that box-averages scanlines directly into
 * a bounded linear RGBA Float32Array without allocating a full-resolution
 * Float32Array for high-resolution HDRs.
 *
 * Supports standard Radiance headers, comments, CRLF/LF, standard orientations,
 * adaptive RLE, raw uncompressed RGBE, and mixed scanlines per Radiance spec.
 */
export function decodeHdrPreview(
  bytes: Uint8Array,
  targetBounds: { maxWidth: number; maxHeight: number; maxPixels?: number },
): DecodedHdrPreview {
  const header = parseRadianceHeader(bytes);
  const { width: srcW, height: srcH, flipX, flipY } = header;
  const { width: dstW, height: dstH } = fitBoundedDimensions(
    srcW,
    srcH,
    targetBounds.maxWidth,
    targetBounds.maxHeight,
    targetBounds.maxPixels ?? MAX_PREVIEW_PIXELS,
  );
  if (dstW * dstH > MAX_PREVIEW_PIXELS) {
    throw new RangeError("HDR preview budget");
  }

  const scanline = new Uint8Array(srcW * 4);
  const accum = new Float32Array(dstW * dstH * 4);
  let pos = header.payloadOffset;

  for (let y = 0; y < srcH; y++) {
    if (pos + 4 > bytes.length) {
      throw new Error("truncated HDR scanline");
    }
    const b0 = bytes[pos] ?? 0;
    const b1 = bytes[pos + 1] ?? 0;
    const b2 = bytes[pos + 2] ?? 0;
    const b3 = bytes[pos + 3] ?? 0;
    const isRle =
      b0 === 2 && b1 === 2 && srcW >= 8 && srcW <= 32767 && (b2 & 0x80) === 0;

    if (isRle) {
      const scanW = (b2 << 8) | b3;
      if (scanW !== srcW) {
        throw new Error("invalid HDR scanline width");
      }
      pos += 4;
      for (let ch = 0; ch < 4; ch++) {
        const chBase = ch * srcW;
        let written = 0;
        while (written < srcW) {
          if (pos >= bytes.length) {
            throw new Error("truncated HDR RLE packet");
          }
          const code = bytes[pos++] ?? 0;
          if (code === 0 || code === 128) {
            throw new Error("invalid HDR RLE packet");
          }
          if (code > 128) {
            const runLen = code - 128;
            if (written + runLen > srcW) {
              throw new Error("HDR RLE run overflow");
            }
            if (pos >= bytes.length) {
              throw new Error("truncated HDR RLE run");
            }
            const val = bytes[pos++] ?? 0;
            scanline.fill(val, chBase + written, chBase + written + runLen);
            written += runLen;
          } else {
            if (written + code > srcW) {
              throw new Error("HDR RLE literal overflow");
            }
            if (pos + code > bytes.length) {
              throw new Error("truncated HDR RLE literal");
            }
            scanline.set(bytes.subarray(pos, pos + code), chBase + written);
            pos += code;
            written += code;
          }
        }
      }
    } else {
      const needed = srcW * 4;
      if (pos + needed > bytes.length) {
        throw new Error("truncated raw HDR scanline");
      }
      scanline.set(bytes.subarray(pos, pos + needed), 0);
      pos += needed;
    }

    const srcY = flipY ? srcH - 1 - y : y;
    const dstY = Math.floor((srcY * dstH) / srcH);
    const rowBase = dstY * dstW * 4;

    for (let x = 0; x < srcW; x++) {
      let r: number;
      let g: number;
      let b: number;
      let e: number;
      if (isRle) {
        r = scanline[x] ?? 0;
        g = scanline[srcW + x] ?? 0;
        b = scanline[srcW * 2 + x] ?? 0;
        e = scanline[srcW * 3 + x] ?? 0;
      } else {
        const p = x * 4;
        r = scanline[p] ?? 0;
        g = scanline[p + 1] ?? 0;
        b = scanline[p + 2] ?? 0;
        e = scanline[p + 3] ?? 0;
      }
      const scale = e === 0 ? 0 : 2 ** (e - 128) / 255;
      const srcX = flipX ? srcW - 1 - x : x;
      const dstX = Math.floor((srcX * dstW) / srcW);
      const idx = rowBase + dstX * 4;
      accum[idx] = (accum[idx] ?? 0) + r * scale;
      accum[idx + 1] = (accum[idx + 1] ?? 0) + g * scale;
      accum[idx + 2] = (accum[idx + 2] ?? 0) + b * scale;
      accum[idx + 3] = (accum[idx + 3] ?? 0) + 1;
    }
  }

  if (pos !== bytes.length) {
    throw new Error("unexpected HDR trailing bytes");
  }

  for (let i = 0; i < accum.length; i += 4) {
    const w = accum[i + 3] ?? 0;
    if (w > 0) {
      accum[i] = (accum[i] ?? 0) / w;
      accum[i + 1] = (accum[i + 1] ?? 0) / w;
      accum[i + 2] = (accum[i + 2] ?? 0) / w;
    }
    accum[i + 3] = 1;
  }

  return {
    sourceWidth: srcW,
    sourceHeight: srcH,
    width: dstW,
    height: dstH,
    pixels: accum,
  };
}
