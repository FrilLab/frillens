/**
 * Bounded header inspection for extended texture container formats (KTX v1,
 * DDS, OpenEXR, TGA). Validates magic bytes and extracts basic dimensions
 * without claiming full payload decoding or GPU transcoding.
 */

export interface ExtendedTextureHeader {
  format: "ktx" | "dds" | "exr" | "tga";
  width: number;
  height: number;
  levels?: number;
  encoding?: string;
}

const KTX1_MAGIC = [
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
];
const DDS_MAGIC = [0x44, 0x44, 0x53, 0x20]; // "DDS "
const EXR_MAGIC = [0x76, 0x2f, 0x31, 0x01]; // 0x01312f76 LE

const MAX_DIM = 65_536;

export function inspectExtendedTextureHeader(
  bytes: Uint8Array,
  format: "ktx" | "dds" | "exr" | "tga",
): ExtendedTextureHeader | null {
  if (bytes.length < 18) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (format === "ktx") {
    if (bytes.length < 64) return null;
    for (let i = 0; i < KTX1_MAGIC.length; i++) {
      if (bytes[i] !== KTX1_MAGIC[i]) return null;
    }
    const endian = view.getUint32(12, true);
    const little = endian === 0x04030201;
    if (!little && endian !== 0x01020304) return null;
    const width = view.getUint32(36, little);
    const height = Math.max(1, view.getUint32(40, little));
    const levels = Math.max(1, view.getUint32(56, little));
    const glInternalFormat = view.getUint32(28, little);
    if (width === 0 || width > MAX_DIM || height > MAX_DIM) return null;
    return {
      format: "ktx",
      width,
      height,
      levels,
      encoding: `glInternalFormat:0x${glInternalFormat.toString(16)}`,
    };
  }

  if (format === "dds") {
    if (bytes.length < 128) return null;
    for (let i = 0; i < DDS_MAGIC.length; i++) {
      if (bytes[i] !== DDS_MAGIC[i]) return null;
    }
    const headerSize = view.getUint32(4, true);
    if (headerSize !== 124) return null;
    const height = view.getUint32(12, true);
    const width = view.getUint32(16, true);
    const mipCount = Math.max(1, view.getUint32(28, true));
    const fourCcBytes = bytes.subarray(84, 88);
    const fourCc = new TextDecoder("ascii", { fatal: false })
      .decode(fourCcBytes)
      .replace(/[^\x20-\x7e]/g, "")
      .trim();
    if (width === 0 || height === 0 || width > MAX_DIM || height > MAX_DIM)
      return null;
    return {
      format: "dds",
      width,
      height,
      levels: mipCount,
      ...(fourCc ? { encoding: fourCc } : {}),
    };
  }

  if (format === "exr") {
    if (bytes.length < 8) return null;
    for (let i = 0; i < EXR_MAGIC.length; i++) {
      if (bytes[i] !== EXR_MAGIC[i]) return null;
    }
    // Parse OpenEXR header attributes up to 4096 bytes for dataWindow (box2i).
    const limit = Math.min(bytes.length, 4096);
    let pos = 8;
    let width = 0;
    let height = 0;
    while (pos < limit) {
      if (bytes[pos] === 0) break;
      const nameEnd = bytes.indexOf(0, pos);
      if (nameEnd < 0 || nameEnd >= limit) break;
      const name = new TextDecoder("ascii", { fatal: false }).decode(
        bytes.subarray(pos, nameEnd),
      );
      pos = nameEnd + 1;
      const typeEnd = bytes.indexOf(0, pos);
      if (typeEnd < 0 || typeEnd >= limit) break;
      pos = typeEnd + 1;
      if (pos + 4 > limit) break;
      const attrSize = view.getInt32(pos, true);
      pos += 4;
      if (attrSize < 0 || pos + attrSize > limit) break;
      if (name === "dataWindow" && attrSize === 16) {
        const xMin = view.getInt32(pos, true);
        const yMin = view.getInt32(pos + 4, true);
        const xMax = view.getInt32(pos + 8, true);
        const yMax = view.getInt32(pos + 12, true);
        width = xMax - xMin + 1;
        height = yMax - yMin + 1;
        break;
      }
      pos += attrSize;
    }
    if (width <= 0 || height <= 0 || width > MAX_DIM || height > MAX_DIM) {
      return { format: "exr", width: 0, height: 0, encoding: "openexr" };
    }
    return { format: "exr", width, height, encoding: "openexr" };
  }

  // TGA header (18 bytes)
  const colorMapType = bytes[1] ?? 255;
  const imageType = bytes[2] ?? 0;
  const validTypes = [1, 2, 3, 9, 10, 11];
  if (colorMapType > 1 || !validTypes.includes(imageType)) return null;
  const width = view.getUint16(12, true);
  const height = view.getUint16(14, true);
  const pixelDepth = bytes[16] ?? 0;
  if (
    width === 0 ||
    height === 0 ||
    width > MAX_DIM ||
    height > MAX_DIM ||
    ![8, 15, 16, 24, 32].includes(pixelDepth)
  ) {
    return null;
  }
  return {
    format: "tga",
    width,
    height,
    encoding: `${pixelDepth}-bit${imageType >= 9 ? " RLE" : ""}`,
  };
}
