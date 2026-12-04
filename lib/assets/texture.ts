import type { AssetFormat, TextureFormat } from "../../types/asset";
import type {
  TextureMetadata,
  TextureValidationStatus,
} from "../../types/model";
import { MAX_ASSET_BYTES } from "./resource";

const KTX2_MAGIC = [
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
];

const KTX2_SUPERCOMPRESSION: Record<number, string> = {
  0: "none",
  1: "BasisLZ",
  2: "Zstandard",
  3: "ZLIB",
};

const MAX_TEXTURE_PIXELS = 40_000_000;

export function isTextureFormat(format: AssetFormat): format is TextureFormat {
  return format === "ktx2" || format === "hdr";
}

export function textureFormat(mime: string): TextureFormat | null {
  const clean = mime.split(";", 1)[0]?.trim().toLowerCase();
  if (clean === "image/ktx2") return "ktx2";
  if (clean === "image/vnd.radiance") return "hdr";
  return null;
}

export function sniffTextureFormat(bytes: Uint8Array): TextureFormat | null {
  if (
    bytes.length >= 12 &&
    KTX2_MAGIC.every((byte, idx) => bytes[idx] === byte)
  ) {
    return "ktx2";
  }
  if (bytes.length >= 10) {
    const head = new TextDecoder("ascii", { fatal: false }).decode(
      bytes.subarray(0, 16),
    );
    if (head.startsWith("#?RADIANCE") || head.startsWith("#?RGBE")) {
      return "hdr";
    }
  }
  return null;
}

function validateHdrScanlines(
  bytes: Uint8Array,
  startOffset: number,
  width: number,
  height: number,
  complete: boolean,
): TextureValidationStatus {
  if (
    startOffset >= bytes.length ||
    (bytes.length - startOffset === 1 && bytes[startOffset] === 0)
  ) {
    return "header_only";
  }
  if (width * height > MAX_TEXTURE_PIXELS) {
    throw new Error("invalid HDR dimensions");
  }
  let pos = startOffset;
  let adaptive: boolean | undefined;
  for (let y = 0; y < height; y++) {
    if (pos + 4 > bytes.length) {
      return "truncated";
    }
    const b0 = bytes[pos] ?? 0;
    const b1 = bytes[pos + 1] ?? 0;
    const b2 = bytes[pos + 2] ?? 0;
    const b3 = bytes[pos + 3] ?? 0;
    // Adaptive RLE marker for scanlines 8 <= width <= 32767
    const rle =
      b0 === 2 && b1 === 2 && width >= 8 && width <= 32767 && (b2 & 0x80) === 0;
    adaptive ??= rle;
    if (complete && adaptive !== rle)
      throw new Error("mixed HDR scanline encoding");
    if (rle) {
      const scanlineWidth = (b2 << 8) | b3;
      if (scanlineWidth !== width) {
        throw new Error("invalid HDR scanline width");
      }
      pos += 4;
      for (let channel = 0; channel < 4; channel++) {
        let written = 0;
        while (written < width) {
          if (pos >= bytes.length) return "truncated";
          const code = bytes[pos++] ?? 0;
          if (code === 0 || code === 128) {
            throw new Error("invalid HDR RLE packet");
          }
          if (code > 128) {
            const runLen = code - 128;
            if (written + runLen > width) {
              throw new Error("HDR RLE run overflow");
            }
            if (pos >= bytes.length) return "truncated";
            pos += 1;
            written += runLen;
          } else {
            if (written + code > width) {
              throw new Error("HDR RLE literal overflow");
            }
            if (pos + code > bytes.length) return "truncated";
            pos += code;
            written += code;
          }
        }
      }
    } else {
      // Uncompressed RGBE: 4 bytes per pixel
      const needed = width * 4;
      if (pos + needed > bytes.length) {
        return "truncated";
      }
      if (complete) {
        for (let offset = pos; offset < pos + needed; offset += 4)
          if (
            bytes[offset] === 1 &&
            bytes[offset + 1] === 1 &&
            bytes[offset + 2] === 1
          )
            throw new Error("unsupported old HDR run encoding");
      }
      pos += needed;
    }
  }
  if (complete && pos !== bytes.length)
    throw new Error("unexpected HDR trailing bytes");
  return "validated_payload";
}

// Logical allocation for known GPU formats, excluding device-specific padding.
function gpuTextureBytes(
  vkFormat: number,
  width: number,
  height: number,
  depth: number,
  levels: number,
  layers: number,
  faces: number,
) {
  const rgba8 = [37, 43, 44, 50].includes(vkFormat);
  if (!rgba8 && (vkFormat < 131 || vkFormat > 146)) return undefined;
  const block = rgba8 ? 1 : 4;
  const bytes = rgba8
    ? 4
    : vkFormat <= 134 || vkFormat === 139 || vkFormat === 140
      ? 8
      : 16;
  let total = 0;
  for (let level = 0; level < Math.max(levels, 1); level++) {
    const factor = 2 ** level;
    total +=
      Math.ceil(Math.max(1, Math.floor(width / factor)) / block) *
      Math.ceil(Math.max(1, Math.floor(height / factor)) / block) *
      Math.max(1, Math.floor(depth / factor)) *
      bytes;
  }
  total *= Math.max(layers, 1) * Math.max(faces, 1);
  return Number.isSafeInteger(total) ? total : undefined;
}

export function inspectTexture(
  bytes: Uint8Array,
  format: TextureFormat,
  complete = false,
): TextureMetadata {
  if (bytes.length === 0 || bytes.length > MAX_ASSET_BYTES) {
    throw new Error("invalid texture size");
  }
  if (format === "ktx2") {
    if (bytes.length < 80) throw new Error("truncated KTX2");
    for (let i = 0; i < KTX2_MAGIC.length; i++) {
      if (bytes[i] !== KTX2_MAGIC[i]) throw new Error("invalid KTX2 header");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const vkFormat = view.getUint32(12, true);
    const width = view.getUint32(20, true);
    const height = view.getUint32(24, true);
    const depth = view.getUint32(28, true);
    const layers = view.getUint32(32, true);
    const faces = view.getUint32(36, true);
    const levels = view.getUint32(40, true);
    const compression = view.getUint32(44, true);
    const dfdOffset = view.getUint32(48, true);
    const dfdLength = view.getUint32(52, true);
    const kvdOffset = view.getUint32(56, true);
    const kvdLength = view.getUint32(60, true);
    const sgdOffset = view.getBigUint64(64, true);
    const sgdLength = view.getBigUint64(72, true);

    if (
      width === 0 ||
      height === 0 ||
      width > 65536 ||
      height > 65536 ||
      depth > 4096 ||
      layers > 2048 ||
      levels > 32 ||
      (faces !== 0 && faces !== 1 && faces !== 6)
    ) {
      throw new Error("invalid KTX2 dimensions");
    }
    const scheme =
      KTX2_SUPERCOMPRESSION[compression] ?? `scheme-${compression}`;
    const knownCompression = Object.hasOwn(KTX2_SUPERCOMPRESSION, compression);
    const warnings: string[] = [];
    let validationStatus: TextureValidationStatus = "validated_payload";

    if (
      bytes.length === 80 &&
      dfdLength === 0 &&
      kvdLength === 0 &&
      sgdLength === 0n
    ) {
      validationStatus = "header_only";
      warnings.push("header_only_payload");
    } else {
      const effectiveLevels = Math.max(1, levels);
      const levelIndexEnd = 80 + effectiveLevels * 24;
      if (bytes.length < levelIndexEnd) {
        throw new Error("truncated KTX2 level index");
      }
      const totalBig = BigInt(bytes.length);
      const minDataStart = BigInt(levelIndexEnd);
      const checkRange = (off: bigint, len: bigint, label: string) => {
        if (len === 0n) return;
        if (off < minDataStart || off > totalBig || len > totalBig - off) {
          throw new Error(`invalid KTX2 ${label} range`);
        }
      };
      checkRange(BigInt(dfdOffset), BigInt(dfdLength), "DFD");
      checkRange(BigInt(kvdOffset), BigInt(kvdLength), "KVD");
      checkRange(sgdOffset, sgdLength, "SGD");
      if (dfdLength >= 4) {
        const dfdSize = view.getUint32(dfdOffset, true);
        if (dfdSize !== dfdLength) {
          throw new Error("invalid KTX2 DFD totalSize");
        }
      }
      for (let level = 0; level < effectiveLevels; level++) {
        const entryOffset = 80 + level * 24;
        const levelOffset = view.getBigUint64(entryOffset, true);
        const levelLength = view.getBigUint64(entryOffset + 8, true);
        const uncompressedLength = view.getBigUint64(entryOffset + 16, true);
        if (levelLength > 0n) {
          checkRange(levelOffset, levelLength, "level");
        }
        if (
          compression === 0 &&
          uncompressedLength > 0n &&
          levelLength !== uncompressedLength
        ) {
          throw new Error("inconsistent uncompressed KTX2 level size");
        }
      }
      if (!knownCompression) {
        validationStatus = "unsupported_compression";
        warnings.push("unsupported_supercompression");
      }
    }

    const gpuBytes = gpuTextureBytes(
      vkFormat,
      width,
      height,
      depth,
      levels,
      layers,
      faces,
    );
    const colorSpace = [43, 50, 132, 134, 136, 138, 146].includes(vkFormat)
      ? "srgb"
      : gpuBytes === undefined
        ? undefined
        : "linear";
    return {
      format: "ktx2",
      width,
      height,
      depth: Math.max(1, depth),
      levels: Math.max(1, levels),
      layers: Math.max(1, layers),
      faces: Math.max(1, faces),
      encoding: `vkFormat:${vkFormat} (${scheme})`,
      ...(gpuBytes !== undefined ? { gpuBytes } : {}),
      ...(colorSpace ? { colorSpace } : {}),
      validationStatus,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  const head = new TextDecoder("ascii", { fatal: false }).decode(
    bytes.subarray(0, Math.min(bytes.length, 4096)),
  );
  if (!head.startsWith("#?RADIANCE") && !head.startsWith("#?RGBE")) {
    throw new Error("invalid HDR header");
  }
  const lines = head.split(/\r?\n/);
  let encoding = "radiance";
  let width = 0;
  let height = 0;
  let orientation = "";
  let payloadOffset = -1;
  let consumedBytes = 0;
  for (let i = 0; i < lines.length && i < 64; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    // Compute exact byte offset of end-of-line in ASCII header
    const lineEnd = consumedBytes + rawLine.length;
    const sepLen =
      bytes[lineEnd] === 0x0d && bytes[lineEnd + 1] === 0x0a
        ? 2
        : bytes[lineEnd] === 0x0a
          ? 1
          : 0;
    consumedBytes = lineEnd + sepLen;
    if (i === 0) continue;
    if (trimmed.startsWith("FORMAT=")) {
      const val = trimmed
        .slice(7)
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, "");
      if (val) encoding = val.slice(0, 64);
      continue;
    }
    const res = /^([-+][XY])\s+(\d+)\s+([-+][XY])\s+(\d+)$/.exec(trimmed);
    if (res) {
      const axis1 = res[1] ?? "";
      const val1 = Number.parseInt(res[2] ?? "0", 10);
      const axis2 = res[3] ?? "";
      const val2 = Number.parseInt(res[4] ?? "0", 10);
      if (axis1[1] === axis2[1]) {
        throw new Error("invalid HDR resolution axes");
      }
      if (axis1.endsWith("Y")) {
        height = val1;
        width = val2;
      } else {
        width = val1;
        height = val2;
      }
      orientation = `${axis1} ${axis2}`;
      payloadOffset = consumedBytes;
      break;
    }
  }
  if (
    payloadOffset < 0 ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 65536 ||
    height > 65536
  ) {
    throw new Error("invalid HDR dimensions");
  }
  const validationStatus = validateHdrScanlines(
    bytes,
    payloadOffset,
    width,
    height,
    complete,
  );
  const warnings: string[] = [];
  if (validationStatus === "header_only") {
    warnings.push("header_only_payload");
  } else if (validationStatus === "truncated") {
    warnings.push("truncated_pixel_payload");
  }
  return {
    format: "hdr",
    ...(encoding === "32-bit_rle_rgbe"
      ? { decodedBytes: width * height * 12, colorSpace: "linear" }
      : {}),
    width,
    height,
    depth: 1,
    levels: 1,
    layers: 1,
    faces: 1,
    encoding,
    validationStatus,
    orientation,
    ...(warnings.length ? { warnings } : {}),
  };
}

export function createTextureBlob(
  content: string,
  encoding: string,
  format: TextureFormat,
): Blob {
  if (encoding !== "base64") {
    throw new Error("unsupported encoding");
  }
  if (content.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4) {
    throw new Error("oversize");
  }
  const binary = atob(content);
  if (binary.length === 0 || binary.length > MAX_ASSET_BYTES) {
    throw new Error("oversize");
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  inspectTexture(bytes, format);
  return new Blob([bytes], {
    type: format === "ktx2" ? "image/ktx2" : "image/vnd.radiance",
  });
}
