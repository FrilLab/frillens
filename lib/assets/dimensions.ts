import type { ImageFormat } from "../../types/asset";
import { SESSION_BUDGETS } from "../runtime/budget";
import { MAX_ASSET_BYTES } from "./resource";
import { matchesRasterSignature } from "./signatures";
import { SvgStageError } from "./svg/types";

const RASTER_MIME: Record<Exclude<ImageFormat, "svg">, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  bmp: "image/bmp",
  ico: "image/vnd.microsoft.icon",
};

export interface RasterHeaderInfo {
  width: number;
  height: number;
  animated?: boolean;
  frames?: number;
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
  const dimensions = { width, height };
  let declared = 0;
  let frames = 0;
  let sequence = 0;
  let imageData = false;
  let frameData = false;
  for (
    let offset = 8, steps = 0;
    steps < 4096 && offset + 12 <= bytes.length;
    steps++
  ) {
    const length = dv.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    const data = offset + 8;
    const next = offset + 12 + length;
    if (next > bytes.length) break;
    if (type === "acTL") {
      if (length !== 8 || declared || imageData) break;
      declared = dv.getUint32(data);
      if (!declared) break;
    } else if (type === "fcTL") {
      if (
        !declared ||
        length !== 26 ||
        (frames && !frameData) ||
        dv.getUint32(data) !== sequence++
      )
        break;
      const w = dv.getUint32(data + 4);
      const h = dv.getUint32(data + 8);
      if (
        !w ||
        !h ||
        w + dv.getUint32(data + 12) > width ||
        h + dv.getUint32(data + 16) > height ||
        (bytes[data + 24] ?? 255) > 2 ||
        (bytes[data + 25] ?? 255) > 1
      )
        break;
      frames++;
      frameData = false;
    } else if (type === "IDAT") {
      imageData = true;
      if (frames === 1 && length) frameData = true;
    } else if (type === "fdAT") {
      if (
        !imageData ||
        !frames ||
        length <= 4 ||
        dv.getUint32(data) !== sequence++
      )
        break;
      frameData = true;
    } else if (type === "IEND") {
      if (length || !imageData) break;
      if (!declared) return { ...dimensions, animated: false };
      if (frames === declared && frameData)
        return { ...dimensions, animated: frames > 1, frames };
      break;
    }
    offset = next;
  }
  return dimensions;
}

function parseGifHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 10) return null;
  const dv = view(bytes);
  const width = dv.getUint16(6, true);
  const height = dv.getUint16(8, true);
  const dimensions = { width, height };
  const packed = bytes[10] ?? 0;
  let offset = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  let frames = 0;
  for (let steps = 0; steps < 4096 && offset < bytes.length; steps++) {
    const intro = bytes[offset];
    if (intro === 0x3b && frames)
      return { ...dimensions, animated: frames > 1, frames };
    if (intro === 0x2c) {
      if (offset + 10 > bytes.length) break;
      const w = dv.getUint16(offset + 5, true);
      const h = dv.getUint16(offset + 7, true);
      if (
        !w ||
        !h ||
        w + dv.getUint16(offset + 1, true) > width ||
        h + dv.getUint16(offset + 3, true) > height
      )
        break;
      const imageFlags = bytes[offset + 9] ?? 0;
      offset +=
        11 + (imageFlags & 0x80 ? 3 * (1 << ((imageFlags & 7) + 1)) : 0);
      frames++;
    } else if (intro === 0x21) {
      offset += 2;
    } else break;
    while (offset < bytes.length) {
      const length = bytes[offset++] ?? 0;
      if (!length) break;
      offset += length;
    }
  }
  return dimensions;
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
  const riffSize = 8 + dv.getUint32(4, true);
  const chunkLength = dv.getUint32(16, true);
  const simpleStatic =
    riffSize === bytes.length &&
    20 + chunkLength + (chunkLength % 2) === riffSize;

  if (chunk === "VP8X") {
    if (bytes.length < 30) return null;
    const flags = bytes[20] ?? 0;
    const width =
      1 +
      ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
    const height =
      1 +
      ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
    const dimensions = { width, height };
    const end = riffSize;
    if (end !== bytes.length || dv.getUint32(16, true) !== 10)
      return dimensions;
    let animationHeader = false;
    let still = false;
    let frames = 0;
    let offset = 30;
    for (let steps = 0; steps < 4096 && offset + 8 <= end; steps++) {
      const length = dv.getUint32(offset + 4, true);
      const type = ascii(bytes, offset, 4);
      const data = offset + 8;
      const next = data + length + (length % 2);
      if (next > end) break;
      if (type === "ANIM") {
        if (animationHeader || length !== 6 || !(flags & 2)) break;
        animationHeader = true;
      } else if (type === "ANMF") {
        if (!animationHeader || length < 24) break;
        const u24 = (start: number) =>
          dv.getUint16(start, true) + (dv.getUint8(start + 2) << 16);
        if (
          2 * u24(data) + 1 + u24(data + 6) > width ||
          2 * u24(data + 3) + 1 + u24(data + 9) > height
        )
          break;
        let inner = data + 16;
        if (ascii(bytes, inner, 4) === "ALPH") {
          const alphaLength = dv.getUint32(inner + 4, true);
          inner += 8 + alphaLength + (alphaLength % 2);
        }
        const image = ascii(bytes, inner, 4);
        if (inner + 8 > data + length || (image !== "VP8 " && image !== "VP8L"))
          break;
        const imageLength = dv.getUint32(inner + 4, true);
        if (
          !imageLength ||
          inner + 8 + imageLength + (imageLength % 2) !== data + length
        )
          break;
        frames++;
      } else if (type === "VP8 " || type === "VP8L") {
        if (animationHeader || flags & 2 || still || !length) break;
        still = true;
      }
      offset = next;
    }
    if (offset === end) {
      if (animationHeader && frames)
        return { ...dimensions, animated: frames > 1, frames };
      if (still) return { ...dimensions, animated: false };
    }
    return dimensions;
  }
  if (chunk === "VP8L") {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = dv.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height, ...(simpleStatic ? { animated: false } : {}) };
  }
  if (chunk === "VP8 ") {
    if (bytes.length < 30) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = dv.getUint16(26, true) & 0x3fff;
    const height = dv.getUint16(28, true) & 0x3fff;
    return { width, height, ...(simpleStatic ? { animated: false } : {}) };
  }
  return null;
}

function parseAvifHeader(bytes: Uint8Array): RasterHeaderInfo | null {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return null;
  const dv = view(bytes);
  const brandEnd = dv.getUint32(0);
  if (brandEnd < 16 || brandEnd > bytes.length || brandEnd % 4) return null;
  let sequenceBrand = ascii(bytes, 8, 4) === "avis";
  for (let offset = 16; offset < Math.min(brandEnd, 256); offset += 4)
    sequenceBrand ||= ascii(bytes, offset, 4) === "avis";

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
  if (!dims) return null;
  function boxes(start: number, end: number, name: string) {
    const result: { start: number; end: number }[] = [];
    for (let i = 0; i < 128 && start + 8 <= end; i++) {
      const size = dv.getUint32(start);
      if (size < 8 || start + size > end) break;
      if (ascii(bytes, start + 4, 4) === name)
        result.push({ start: start + 8, end: start + size });
      start += size;
    }
    return result;
  }
  const movies = boxes(brandEnd, bytes.length, "moov");
  if (!sequenceBrand && !movies.length && brandEnd <= 256)
    return { ...dims, animated: false };
  if (!sequenceBrand || movies.length !== 1 || !movies[0]) return dims;
  const tracks = boxes(movies[0].start, movies[0].end, "trak");
  // Single picture track with one AV1 sample description. More complex
  // tracks remain eligible for the browser's static representation.
  if (tracks.length !== 1 || !tracks[0]) return dims;
  const media = boxes(tracks[0].start, tracks[0].end, "mdia")[0];
  if (!media) return dims;
  const info = boxes(media.start, media.end, "minf")[0];
  if (!info) return dims;
  const table = boxes(info.start, info.end, "stbl")[0];
  if (!table) return dims;
  const desc = boxes(table.start, table.end, "stsd")[0];
  const sizes = boxes(table.start, table.end, "stsz")[0];
  if (
    !desc ||
    desc.end - desc.start < 44 ||
    dv.getUint32(desc.start + 4) !== 1 ||
    ascii(bytes, desc.start + 12, 4) !== "av01" ||
    dv.getUint16(desc.start + 40) !== dims.width ||
    dv.getUint16(desc.start + 42) !== dims.height ||
    !sizes ||
    sizes.end - sizes.start < 12
  )
    return dims;
  const frames = dv.getUint32(sizes.start + 8);
  const sampleSize = dv.getUint32(sizes.start + 4);
  if (!frames || sizes.end - sizes.start !== 12 + (sampleSize ? 0 : frames * 4))
    return dims;
  return { ...dims, animated: frames > 1, frames };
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

export function validatedRasterBlob(
  bytes: Uint8Array<ArrayBuffer>,
  format: Exclude<ImageFormat, "svg">,
): Blob {
  if (bytes.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "empty_response",
    );
  }
  if (bytes.length > MAX_ASSET_BYTES) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "source_bytes_exceeded",
    );
  }
  if (!matchesRasterSignature(bytes, format)) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "signature_mismatch",
    );
  }
  const dims = parseRasterDimensions(bytes, format);
  if (!dims && (format === "bmp" || format === "ico")) {
    throw new SvgStageError(
      "invalid",
      "decoding",
      "invalid_svg",
      "invalid_raster_header",
    );
  }
  if (dims && !isWithinRasterBounds(dims)) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "raster_dimensions_exceeded",
    );
  }
  return new Blob([bytes], { type: RASTER_MIME[format] });
}
