import type { ImageFormat } from "../../types/asset";
import { SESSION_BUDGETS } from "../runtime/budget";

export interface RasterHeaderInfo {
  width: number;
  height: number;
  animated?: boolean;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function parsePngHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return null;
  const dv = view(bytes);
  const width = dv.getUint32(16, false);
  const height = dv.getUint32(20, false);
  let animated = false;
  // Walk top-level chunks boundedly up to first IDAT to detect APNG acTL chunk.
  let offset = 8;
  for (let steps = 0; steps < 64 && offset + 8 <= bytes.length; steps++) {
    const len = dv.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, 4);
    if (type === "acTL") {
      animated = true;
      break;
    }
    if (type === "IDAT" || type === "IEND") break;
    const next = offset + 12 + len;
    if (next <= offset || next > bytes.length) break;
    offset = next;
  }
  return { width, height, animated };
}

function parseGifHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 10) return null;
  const dv = view(bytes);
  const width = dv.getUint16(6, true);
  const height = dv.getUint16(8, true);
  let animated: boolean | undefined;
  if (bytes.length > 13) {
    // Bounded walk of GIF blocks to check for >1 image descriptors (animated GIF).
    const packed = bytes[10] ?? 0;
    let offset =
      13 + ((packed & 0x80) !== 0 ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
    let imageCount = 0;
    for (let steps = 0; steps < 256 && offset < bytes.length; steps++) {
      const intro = bytes[offset];
      if (intro === 0x3b) break; // Trailer
      if (intro === 0x2c) {
        // Image Descriptor
        imageCount += 1;
        if (imageCount >= 2) {
          animated = true;
          break;
        }
        if (offset + 10 > bytes.length) break;
        const imgPacked = bytes[offset + 9] ?? 0;
        offset +=
          10 +
          ((imgPacked & 0x80) !== 0 ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0) +
          1; // +1 LZW min code size
        while (offset < bytes.length) {
          const subLen = bytes[offset] ?? 0;
          offset += 1;
          if (subLen === 0) break;
          offset += subLen;
        }
      } else if (intro === 0x21) {
        // Extension block
        offset += 2;
        while (offset < bytes.length) {
          const subLen = bytes[offset] ?? 0;
          offset += 1;
          if (subLen === 0) break;
          offset += subLen;
        }
      } else {
        break;
      }
    }
    if (animated === undefined && imageCount === 1) animated = false;
  }
  return animated !== undefined
    ? { width, height, animated }
    : { width, height };
}

function parseJpegHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const dv = view(bytes);
  let offset = 2;
  for (let steps = 0; steps < 256 && offset + 4 <= bytes.length; steps++) {
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = dv.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) break;
    // SOF markers (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC)
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && length >= 7) {
      const height = dv.getUint16(offset + 3, false);
      const width = dv.getUint16(offset + 5, false);
      return { width, height };
    }
    offset += length;
  }
  return null;
}

function parseWebpHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 20) return null;
  const chunk = ascii(bytes, 12, 4);
  const dv = view(bytes);
  if (chunk === "VP8X") {
    if (bytes.length < 30) return null;
    const flags = bytes[20] ?? 0;
    const width =
      1 +
      ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const height =
      1 +
      ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    return { width, height, animated: (flags & 0x02) !== 0 };
  }
  if (chunk === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = dv.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height, animated: false };
  }
  if (chunk === "VP8 ") {
    if (bytes.length < 30) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = dv.getUint16(26, true) & 0x3fff;
    const height = dv.getUint16(28, true) & 0x3fff;
    return { width, height, animated: false };
  }
  return null;
}

function parseAvifHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return null;
  const dv = view(bytes);
  const animated = ascii(bytes, 8, 4) === "avis";

  const scanContainer = (
    start: number,
    end: number,
    depth: number,
  ): { width: number; height: number } | null => {
    if (depth > 5) return null;
    let offset = start;
    for (let steps = 0; steps < 128 && offset + 8 <= end; steps++) {
      let size = dv.getUint32(offset, false);
      const type = ascii(bytes, offset + 4, 4);
      let header = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        const hi = dv.getUint32(offset + 8, false);
        const lo = dv.getUint32(offset + 12, false);
        size = hi * 2 ** 32 + lo;
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header || offset + size > end) break;
      const boxEnd = offset + size;
      if (type === "ispe" && offset + header + 12 <= boxEnd) {
        const width = dv.getUint32(offset + header + 4, false);
        const height = dv.getUint32(offset + header + 8, false);
        return { width, height };
      }
      if (type === "meta" && offset + header + 4 < boxEnd) {
        const nested = scanContainer(offset + header + 4, boxEnd, depth + 1);
        if (nested) return nested;
      } else if (type === "iprp" || type === "ipco") {
        const nested = scanContainer(offset + header, boxEnd, depth + 1);
        if (nested) return nested;
      }
      offset = boxEnd;
    }
    return null;
  };

  const dims = scanContainer(0, bytes.length, 0);
  return dims ? { ...dims, animated } : null;
}

function parseBmpHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 26 || ascii(bytes, 0, 2) !== "BM") return null;
  const dv = view(bytes);
  const offset = dv.getUint32(10, true);
  const size = dv.getUint32(14, true);
  if (offset < 14 + size || offset >= bytes.length) return null;
  if (size === 12) {
    return { width: dv.getUint16(18, true), height: dv.getUint16(20, true) };
  }
  if (size < 40 || 14 + size > bytes.length) return null;
  return {
    width: dv.getInt32(18, true),
    height: Math.abs(dv.getInt32(22, true)),
  };
}

function parseIcoHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 22) return null;
  const dv = view(bytes);
  const count = dv.getUint16(4, true);
  const directoryEnd = 6 + count * 16;
  if (!count || count > 256 || directoryEnd > bytes.length) return null;
  let largest: RasterHeaderInfo | null = null;
  for (let i = 6; i < directoryEnd; i += 16) {
    const width = bytes[i] || 256;
    const height = bytes[i + 1] || 256;
    const size = dv.getUint32(i + 8, true);
    const offset = dv.getUint32(i + 12, true);
    if (size < 12 || offset < directoryEnd || offset + size > bytes.length)
      return null;
    const payload = bytes.subarray(offset, offset + size);
    const png = parsePngHeader(payload);
    const dib = view(payload);
    const headerSize = dib.getUint32(0, true);
    const actual =
      png ??
      (headerSize === 12
        ? {
            width: dib.getUint16(4, true),
            height: dib.getUint16(6, true) / 2,
          }
        : headerSize >= 40 && headerSize <= size
          ? {
              width: dib.getInt32(4, true),
              height: Math.abs(dib.getInt32(8, true)) / 2,
            }
          : null);
    // A directory entry does not constrain a forged embedded image header.
    if (!actual || actual.width !== width || actual.height !== height)
      return null;
    if (!largest || width * height > largest.width * largest.height)
      largest = { width, height };
  }
  return largest;
}

/**
 * Extracts width, height, and animation flags from raster container headers
 * before handing bytes to browser image decoding.
 */
export function parseRasterDimensions(
  bytes: Uint8Array,
  format: Exclude<ImageFormat, "svg">,
): RasterHeaderInfo | null {
  switch (format) {
    case "png":
      return parsePngHeader(bytes);
    case "gif":
      return parseGifHeader(bytes);
    case "jpeg":
      return parseJpegHeader(bytes);
    case "webp":
      return parseWebpHeader(bytes);
    case "avif":
      return parseAvifHeader(bytes);
    case "bmp":
      return parseBmpHeader(bytes);
    case "ico":
      return parseIcoHeader(bytes);
  }
}

export function isWithinRasterBounds(info: RasterHeaderInfo): boolean {
  return (
    info.width > 0 &&
    info.height > 0 &&
    info.width <= SESSION_BUDGETS.maxRasterDimension &&
    info.height <= SESSION_BUDGETS.maxRasterDimension &&
    info.width * info.height <= SESSION_BUDGETS.maxDecodedPixels
  );
}
