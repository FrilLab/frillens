import { sanitizeLeafFilename } from "./resource";

// Internal ZIP entry bound, not a user selection limit.
export const MAX_BATCH_FILES = 200;
export const MAX_BATCH_BYTES = 25 * 1024 * 1024;
export const MAX_FILE_ARCHIVE_BYTES = 1024 * 1024 * 1024;
export const MAX_PACKAGE_FILES = 64;
export const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_PATH_DEPTH = 8;
const RESERVED_WINDOWS_STEMS = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export interface ZipEntry {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++)
    crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  return crc >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    crc = (crc >>> 8) ^ (CRC32_TABLE[(crc ^ (bytes[index] ?? 0)) & 0xff] ?? 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function safeZipName(name: string, used: Set<string>): string {
  const sanitized = sanitizeLeafFilename(name, "asset").replace(/\.+$/, "");
  const stemPrefix = sanitized.split(".")[0] ?? "";
  const base = RESERVED_WINDOWS_STEMS.test(stemPrefix)
    ? `_${sanitized}`
    : sanitized;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  let unique = base;
  let suffix = 2;
  while (used.has(unique.toLowerCase())) {
    unique = `${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  used.add(unique.toLowerCase());
  return unique;
}

/**
 * Validates a relative archive path for dedicated multi-file packages (#50).
 * Rejects traversal, absolute paths, drive letters, URI schemes, control chars,
 * Windows reserved device names, excessive nesting, and unsafe characters.
 */
export function validateSafeZipRelativePath(rawPath: string): string | null {
  if (
    !rawPath ||
    rawPath.length > 240 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ZIP path safety validation
    /[\x00-\x1f\x7f\\]/.test(rawPath) ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)
  ) {
    return null;
  }
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  // Re-check after decoding %2e%2e / %2f / %5c / control characters
  if (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ZIP path safety validation
    /[\x00-\x1f\x7f\\]/.test(decoded) ||
    decoded.startsWith("/") ||
    decoded.endsWith("/")
  ) {
    return null;
  }
  const segments = decoded.split("/");
  if (segments.length === 0 || segments.length > MAX_ZIP_PATH_DEPTH) {
    return null;
  }
  const normalized: string[] = [];
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      !/^[a-zA-Z0-9._-]+$/.test(segment)
    ) {
      return null;
    }
    const dot = segment.lastIndexOf(".");
    const stem = dot > 0 ? segment.slice(0, dot) : segment;
    if (!stem || RESERVED_WINDOWS_STEMS.test(stem)) {
      return null;
    }
    normalized.push(segment);
  }
  return normalized.join("/");
}

function buildZipBlob(
  resolved: Array<{ path: string; bytes: Uint8Array<ArrayBuffer> }>,
  maxFiles: number,
  maxBytes: number,
): Blob {
  if (resolved.length === 0 || resolved.length > maxFiles) {
    throw new Error("file limit");
  }
  let total = 0;
  let offset = 0;
  let directorySize = 0;
  const parts: BlobPart[] = [];
  const directory: BlobPart[] = [];
  const encoder = new TextEncoder();
  for (const entry of resolved) {
    total += entry.bytes.length;
    if (total > maxBytes) throw new Error("byte limit");
    const name = encoder.encode(entry.path);
    const checksum = crc32(entry.bytes);
    const local = new Uint8Array(30);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(12, 33, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, entry.bytes.length, true);
    lv.setUint32(22, entry.bytes.length, true);
    lv.setUint16(26, name.length, true);
    parts.push(local, name, entry.bytes);

    const central = new Uint8Array(46);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(14, 33, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, entry.bytes.length, true);
    cv.setUint32(24, entry.bytes.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    directory.push(central, name);
    directorySize += central.length + name.length;
    offset += local.length + name.length + entry.bytes.length;
  }
  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, resolved.length, true);
  view.setUint16(10, resolved.length, true);
  view.setUint32(12, directorySize, true);
  view.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end], { type: "application/zip" });
}

// ZIP32 stored entries only: no compression dependency, flat names, bounded size.
export function createAssetZip(entries: ZipEntry[]): Blob {
  const names = new Set<string>();
  const resolved = entries.map((entry) => ({
    path: safeZipName(entry.name, names),
    bytes: entry.bytes,
  }));
  return buildZipBlob(resolved, MAX_BATCH_FILES, MAX_BATCH_BYTES);
}

// ZIP32 package builder allowing pre-validated nested relative paths without collisions (#50).
export function createStructuredZip(
  entries: ZipEntry[],
  options?: { maxFiles?: number; maxBytes?: number },
): Blob {
  const used = new Set<string>();
  const resolved = entries.map((entry) => {
    const safePath = validateSafeZipRelativePath(entry.name);
    if (!safePath) {
      throw new Error("unsafe package path");
    }
    const lower = safePath.toLowerCase();
    if (used.has(lower)) {
      throw new Error("duplicate package path");
    }
    used.add(lower);
    return { path: safePath, bytes: entry.bytes };
  });
  return buildZipBlob(
    resolved,
    options?.maxFiles ?? MAX_PACKAGE_FILES,
    options?.maxBytes ?? MAX_PACKAGE_BYTES,
  );
}
