import type { AssetFormat, ImageFormat, ModelFormat } from "../../types/asset";
import { parseRasterDimensions } from "./dimensions";
import { MAX_MODEL_BYTES } from "./resource";
import { matchesRasterSignature } from "./signatures";
import { inspectTexture, sniffTextureFormat } from "./texture";
import { validateSafeZipRelativePath } from "./zip";

export const COMPONENT_BYTE_SIZES: Record<number, number> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
};

export const TYPE_COMPONENT_COUNTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

export const INDEX_COMPONENT_TYPES = new Set([5121, 5123, 5125]);

export const PHYSICAL_MATERIAL_EXTENSIONS = [
  "KHR_materials_transmission",
  "KHR_materials_volume",
  "KHR_materials_sheen",
  "KHR_materials_specular",
  "KHR_materials_anisotropy",
] as const;

export const SUPPORTED_CORE_EXTENSIONS = new Set([
  ...PHYSICAL_MATERIAL_EXTENSIONS,
  "KHR_mesh_quantization",
  "KHR_materials_unlit",
  "KHR_texture_transform",
  "KHR_materials_pbrSpecularGlossiness",
  "KHR_materials_emissive_strength",
  "KHR_materials_ior",
  "KHR_texture_basisu",
  "EXT_texture_webp",
]);

const RASTER_TEXTURE_FORMATS: Array<Exclude<ImageFormat, "svg">> = [
  "png",
  "jpeg",
  "webp",
  "avif",
  "gif",
];

export const MIME_BY_IMAGE_FORMAT: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  ktx2: "image/ktx2",
  hdr: "image/vnd.radiance",
};

export const EXT_BY_IMAGE_FORMAT: Record<string, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  avif: "avif",
  gif: "gif",
  ktx2: "ktx2",
  hdr: "hdr",
};

export interface ParsedModelContainer {
  jsonBytes: Uint8Array;
  binChunk: Uint8Array | null;
  binLength?: number | null | { maxUnobservedBinBytes: number };
}

export function isModelFormat(format: AssetFormat): format is ModelFormat {
  return format === "glb" || format === "gltf";
}

export function modelFormat(mime: string): ModelFormat | null {
  const clean = mime.split(";", 1)[0]?.trim().toLowerCase();
  if (clean === "model/gltf-binary") return "glb";
  if (clean === "model/gltf+json") return "gltf";
  return null;
}

export function sniffModelFormat(bytes: Uint8Array): ModelFormat | null {
  if (bytes.length >= 20) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (
      view.getUint32(0, true) === 0x46546c67 &&
      view.getUint32(4, true) === 2
    ) {
      return "glb";
    }
  }
  if (bytes.length > 0 && bytes.length <= MAX_MODEL_BYTES) {
    try {
      const sample = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, Math.min(bytes.length, 4096)),
      );
      if (sample.trimStart().startsWith("{") && sample.includes('"asset"')) {
        return "gltf";
      }
    } catch {}
  }
  return null;
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid model object");
  }
  return value as Record<string, unknown>;
}

export function collection(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10000) {
    throw new Error("invalid model collection");
  }
  return value;
}

export function nonNegSafeInt(value: unknown, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("invalid integer value");
  }
  return value;
}

export function parseContainer(
  bytes: Uint8Array,
  format: ModelFormat,
  limit = MAX_MODEL_BYTES,
): ParsedModelContainer {
  if (bytes.length === 0 || bytes.length > limit) {
    throw new Error("invalid model size");
  }
  if (format === "gltf") {
    return { jsonBytes: bytes, binChunk: null };
  }
  if (bytes.length < 20) throw new Error("truncated GLB");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.length
  ) {
    throw new Error("invalid GLB header");
  }
  let offset = 12;
  let jsonBytes: Uint8Array | null = null;
  let binChunk: Uint8Array | null = null;
  let chunks = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length || ++chunks > 32) {
      throw new Error("invalid GLB chunk");
    }
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    if (length % 4 !== 0 || end > bytes.length) {
      throw new Error("invalid GLB chunk length");
    }
    if (chunks === 1) {
      if (type !== 0x4e4f534a) throw new Error("missing JSON chunk");
      jsonBytes = bytes.subarray(start, end);
    } else if (type === 0x4e4f534a) {
      throw new Error("duplicate JSON chunk");
    } else if (type === 0x004e4942) {
      if (binChunk !== null) throw new Error("duplicate BIN chunk");
      binChunk = bytes.subarray(start, end);
    }
    offset = end;
  }
  if (!jsonBytes) throw new Error("missing model JSON");
  return { jsonBytes, binChunk };
}

export function safeReferenceName(value: string): string {
  const leaf = value.split(/[?#]/, 1)[0]?.split("/").pop() ?? "";
  return leaf.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

export function sanitizeDisplayUri(value: string): string {
  // Strip query, hash, and userinfo to prevent leaking signed URL tokens or credentials.
  const withoutFrag = value.split("#", 1)[0] ?? value;
  const withoutQuery = withoutFrag.split("?", 1)[0] ?? withoutFrag;
  return withoutQuery
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/, "")
    .replace(/^\/+/, "")
    .slice(0, 240);
}

export function parseDataUriBytes(
  uri: string,
  maxBytes: number,
): { mime: string; bytes: Uint8Array<ArrayBuffer> } | null {
  const comma = uri.indexOf(",");
  if (comma < 5) return null;
  const meta = uri.slice(5, comma);
  const parts = meta.split(";");
  const mime = (parts[0] || "application/octet-stream").trim().toLowerCase();
  const isBase64 = parts
    .slice(1)
    .some((p) => p.trim().toLowerCase() === "base64");
  const payload = uri.slice(comma + 1);
  if (isBase64) {
    const clean = payload.replace(/\s+/g, "");
    if (clean.length > Math.ceil(maxBytes / 3) * 4) {
      throw new RangeError("oversize embedded data");
    }
    const binary = atob(clean);
    if (binary.length === 0 || binary.length > maxBytes) {
      throw new RangeError("oversize embedded data");
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mime, bytes };
  }
  if (payload.length > maxBytes * 3) {
    throw new RangeError("oversize embedded data");
  }
  const text = decodeURIComponent(payload);
  const encoded = new TextEncoder().encode(text);
  if (encoded.length === 0 || encoded.length > maxBytes) {
    throw new RangeError("oversize embedded data");
  }
  const copy = new Uint8Array(encoded.length);
  copy.set(encoded);
  return { mime, bytes: copy };
}

export function detectImagePayload(bytes: Uint8Array): {
  format: AssetFormat;
  mimeType: string;
  width?: number;
  height?: number;
} | null {
  for (const fmt of RASTER_TEXTURE_FORMATS) {
    if (matchesRasterSignature(bytes, fmt)) {
      const dims = parseRasterDimensions(bytes, fmt);
      return {
        format: fmt,
        mimeType: MIME_BY_IMAGE_FORMAT[fmt] ?? "image/png",
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      };
    }
  }
  const texFmt = sniffTextureFormat(bytes);
  if (texFmt) {
    const meta = inspectTexture(bytes, texFmt);
    return {
      format: texFmt,
      mimeType: MIME_BY_IMAGE_FORMAT[texFmt] ?? "application/octet-stream",
      width: meta.width,
      height: meta.height,
    };
  }
  return null;
}

export function safeIdentifierList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error("invalid extension list");
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > 80) {
      throw new Error("invalid extension name");
    }
    const safe = item.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!result.includes(safe)) result.push(safe);
  }
  return result;
}

export function classifySafeRelativeDependencyUri(
  rawUri: string,
): string | null {
  if (!rawUri || rawUri.length > 8192) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUri)) return null;
  const clean = rawUri.split("#", 1)[0]?.split("?", 1)[0] ?? "";
  return validateSafeZipRelativePath(clean);
}
