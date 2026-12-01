import type { AssetFormat, TextureFormat } from "../../types/asset";
import type { TextureMetadata } from "../../types/model";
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

export function isTextureFormat(format: AssetFormat): format is TextureFormat {
  return format === "ktx2" || format === "hdr";
}

export function textureFormat(mime: string): TextureFormat | null {
  const clean = mime.split(";", 1)[0]?.trim().toLowerCase();
  if (clean === "image/ktx2") return "ktx2";
  if (clean === "image/vnd.radiance") return "hdr";
  return null;
}

export function inspectTexture(
  bytes: Uint8Array,
  format: TextureFormat,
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
    if (width === 0 || height === 0 || width > 65536 || height > 65536) {
      throw new Error("invalid KTX2 dimensions");
    }
    const scheme =
      KTX2_SUPERCOMPRESSION[compression] ?? `scheme-${compression}`;
    return {
      format: "ktx2",
      width,
      height,
      depth: Math.max(1, depth),
      levels: Math.max(1, levels),
      layers: Math.max(1, layers),
      faces: Math.max(1, faces),
      encoding: `vkFormat:${vkFormat} (${scheme})`,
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
  for (const line of lines.slice(1, 64)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("FORMAT=")) {
      const val = trimmed
        .slice(7)
        .trim()
        .replace(/[^a-zA-Z0-9._-]/g, "");
      if (val) encoding = val.slice(0, 64);
      continue;
    }
    const res = /^[-+]Y\s+(\d+)\s+[-+]X\s+(\d+)$/.exec(trimmed);
    if (res) {
      height = Number.parseInt(res[1] ?? "0", 10);
      width = Number.parseInt(res[2] ?? "0", 10);
      break;
    }
  }
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 65536 ||
    height > 65536
  ) {
    throw new Error("invalid HDR dimensions");
  }
  return {
    format: "hdr",
    width,
    height,
    depth: 1,
    levels: 1,
    layers: 1,
    faces: 1,
    encoding,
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
