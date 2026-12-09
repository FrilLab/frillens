import type { Asset, AssetClassification } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import { classifyExtendedExtension, extendedFormat } from "./extended-formats";
import { isMediaCategory, isMediaFormat } from "./media";

export const MAX_ASSETS = 200;
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;
// Complete bodies cross the Chrome bridge as base64 (32 MiB -> ~43 MiB).
export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
export const MAX_MODEL_BYTES = 16 * 1024 * 1024;
export const MAX_TEXTURE_BUFFER_BYTES = 16 * 1024 * 1024;
export const MAX_SESSION_MS = 10 * 60 * 1000;

export function maxBytesForFormat(format: Asset["format"]): number {
  if (format === "glb" || format === "gltf") return MAX_MODEL_BYTES;
  if (format === "hdr" || format === "ktx2") return MAX_TEXTURE_BUFFER_BYTES;
  const extended = extendedFormat(format);
  if (extended && extended.category !== "image") return MAX_MEDIA_BYTES;
  if (
    ["mp4", "webm", "mov", "mp3", "wav", "m4a", "ogg", "flac"].includes(format)
  )
    return MAX_MEDIA_BYTES;
  return MAX_ASSET_BYTES;
}

const AMBIGUOUS_IMAGE_MIMES = new Set([
  "",
  "text/plain",
  "application/xml",
  "text/xml",
  "application/octet-stream",
  "image/svg",
]);

const RESERVED_WINDOWS_STEMS = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

const EXT_CLASSIFICATION: Record<string, AssetClassification> = {
  png: { format: "png", category: "image" },
  apng: { format: "png", category: "animation" },
  jpg: { format: "jpeg", category: "image" },
  jpeg: { format: "jpeg", category: "image" },
  webp: { format: "webp", category: "image" },
  avif: { format: "avif", category: "image" },
  gif: { format: "gif", category: "animation" },
  svg: { format: "svg", category: "vector" },
  bmp: { format: "bmp", category: "image" },
  ico: { format: "ico", category: "image" },
  mp3: { format: "mp3", category: "audio" },
  wav: { format: "wav", category: "audio" },
  m4a: { format: "m4a", category: "audio" },
  ogg: { format: "ogg", category: "audio" },
  opus: { format: "ogg", category: "audio" },
  flac: { format: "flac", category: "audio" },
  mp4: { format: "mp4", category: "video" },
  webm: { format: "webm", category: "video" },
  mov: { format: "mov", category: "video" },
  m3u8: { format: "hls", category: "video" },
  mpd: { format: "dash", category: "video" },
  ktx2: { format: "ktx2", category: "image" },
  hdr: { format: "hdr", category: "image" },
  glb: { format: "glb", category: "model" },
  gltf: { format: "gltf", category: "model" },
  ttf: { format: "ttf", category: "font" },
  otf: { format: "otf", category: "font" },
  woff: { format: "woff", category: "font" },
  woff2: { format: "woff2", category: "font" },
};

export interface NetworkBinaryBuffer {
  url: string;
  name: string;
  size: number | null;
  startedAt: number;
  read: (callback: (content: string, encoding: string) => void) => void;
}

export interface NetworkImage extends AssetClassification {
  url: string;
  name: string;
  size: number | null;
  status: number;
  startedAt: number;
  formatConfidence?: "inferred" | "confirmed";
  mime: string;
  read: (callback: (content: string, encoding: string) => void) => void;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function sanitizeLeafFilename(raw: string, fallback = "image"): string {
  const leaf = raw.split(/[\\/]/).pop() || fallback;
  let decoded = leaf;
  try {
    decoded = decodeURIComponent(leaf);
  } catch {}
  let safe =
    decoded.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || fallback;
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  if (RESERVED_WINDOWS_STEMS.test(stem)) {
    safe = `_${stem}${ext}`;
  }
  return safe.slice(0, 100);
}

export function assetFilename(url: URL, format: Asset["format"]): string {
  return assetFilenameFromName(
    url.pathname.split("/").pop() || "image",
    format,
  );
}

const ENDPOINT_EXTENSION =
  /\.(?:php\d*|phtml|asp|aspx|ashx|axd|jsp|jspx|cgi|cfm)$/i;

// Only strip recognized image/endpoint suffixes, not arbitrary dotted names.
function stripImageSuffixes(stem: string): string {
  let result = stem;
  while (result) {
    const extension = result.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
    if (!extension) break;
    const classification = Object.hasOwn(EXT_CLASSIFICATION, extension)
      ? EXT_CLASSIFICATION[extension]
      : classifyExtendedExtension(extension);
    if (
      !ENDPOINT_EXTENSION.test(result) &&
      classification?.category !== "image" &&
      classification?.category !== "animation" &&
      classification?.category !== "vector"
    )
      break;
    result = result.replace(/\.[^.]*$/, "");
  }
  return result;
}

export function assetFilenameFromName(
  name: string,
  format: Asset["format"],
): string {
  const safe = sanitizeLeafFilename(name);
  if (format === "unknown") return safe;
  const extension = safe.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  const matches =
    extension === format ||
    Boolean(
      extension && extendedFormat(format)?.extensions.includes(extension),
    ) ||
    (format === "hls" && extension === "m3u8") ||
    (format === "dash" && extension === "mpd") ||
    (format === "ogg" && extension === "opus") ||
    (format === "jpeg" && extension === "jpg") ||
    (format === "png" && extension === "apng");
  if (matches && safe.length <= 100) {
    const originalStem = safe.replace(/\.[^.]*$/, "");
    const stem = stripImageSuffixes(originalStem);
    if (stem === originalStem) return safe;
    return sanitizeLeafFilename(`${stem || "image"}.${extension}`);
  }
  const stem = (
    stripImageSuffixes(safe.replace(/\.[^.]*$/, "")) || "image"
  ).slice(0, 80);
  return `${RESERVED_WINDOWS_STEMS.test(stem) ? `_${stem}` : stem}.${format === "jpeg" ? "jpg" : format}`;
}

export function isAmbiguousImageMime(mimeType: string): boolean {
  const rawMime = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return AMBIGUOUS_IMAGE_MIMES.has(rawMime);
}

function responseHeaders(
  response: Record<string, unknown>,
  name: string,
): string[] {
  if (!Array.isArray(response.headers)) return [];
  const values = new Set<string>();
  for (const value of response.headers.slice(0, 200)) {
    const header = record(value);
    if (
      typeof header.name === "string" &&
      header.name.toLowerCase() === name &&
      typeof header.value === "string"
    ) {
      values.add(header.value.trim());
    }
  }
  return [...values];
}

function responseMime(response: Record<string, unknown>): string {
  const content = record(response.content);
  if (typeof content.mimeType === "string" && content.mimeType)
    return content.mimeType;
  const values = responseHeaders(response, "content-type");
  return values.length === 1 ? (values[0] ?? "") : "";
}

/** Prefer decoded HAR content; use wire lengths only for complete identity
 * responses. Never use transferSize or a partial response's length.
 */
export function observedHarSize(value: unknown): number | null {
  const response = record(value);
  const content = record(response.content);
  const positive = (size: unknown): size is number =>
    typeof size === "number" && Number.isSafeInteger(size) && size > 0;
  if (
    response.status === 206 ||
    responseHeaders(response, "content-range").length
  )
    return null;
  if (positive(content.size)) return content.size;
  if (response.status !== 200) return null;
  const encodings = responseHeaders(response, "content-encoding");
  if (encodings.some((value) => value.toLowerCase() !== "identity"))
    return null;
  const lengths = responseHeaders(response, "content-length");
  if (lengths.length) {
    const length = lengths[0] ?? "";
    if (lengths.length !== 1 || !/^\d+$/.test(length)) return null;
    const declared = Number(length);
    return positive(declared) ? declared : null;
  }
  if (responseHeaders(response, "transfer-encoding").length) return null;
  return positive(response.bodySize) ? response.bodySize : null;
}

export function isNonAssetMime(value: string): boolean {
  const mime = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    /^(?:text\/(?:html|css|javascript|ecmascript)|application\/(?:xhtml\+xml|json|[^/;]+\+json|javascript|ecmascript))$/.test(
      mime,
    ) && !classifyAssetMimeType(mime)
  );
}

export function networkNonAsset(value: unknown) {
  const entry = record(value);
  const request = record(entry.request);
  const response = record(entry.response);
  // Negative evidence must belong to an image request or an actual HTML
  // navigation, not an unrelated fetch that may use content negotiation.
  if (
    (entry._resourceType !== "image" && entry._resourceType !== "document") ||
    request.method !== "GET" ||
    response.status !== 200 ||
    typeof request.url !== "string" ||
    request.url.length > 8192
  )
    return null;
  const mime = responseMime(response);
  if (!isNonAssetMime(mime)) return null;
  if (
    entry._resourceType === "document" &&
    !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(mime.trim())
  )
    return null;
  const startedAt =
    typeof entry.startedDateTime === "string"
      ? Date.parse(entry.startedDateTime)
      : Number.NaN;
  if (!Number.isFinite(startedAt)) return null;
  try {
    const url = new URL(request.url);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return null;
    url.hash = "";
    return { url: url.href, mime, startedAt, size: observedHarSize(response) };
  } catch {
    return null;
  }
}

export function networkImage(value: unknown): NetworkImage | null {
  const entry = record(value);
  const request = record(entry.request);
  const response = record(entry.response);

  if (
    request.method !== "GET" ||
    typeof request.url !== "string" ||
    request.url.length > 8192 ||
    typeof response.status !== "number" ||
    ((response.status < 200 || response.status >= 300) &&
      response.status !== 304) ||
    response.status === 206 ||
    typeof entry.getContent !== "function"
  ) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    return null;
  }

  url.hash = "";

  const mime = responseMime(response);
  const rawMime = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  let classification = classifyAssetMimeType(mime);
  let formatConfidence: "inferred" | "confirmed" = "confirmed";

  if (!classification && AMBIGUOUS_IMAGE_MIMES.has(rawMime)) {
    const ext = url.pathname.split(".").pop()?.toLowerCase() ?? "";
    if (Object.hasOwn(EXT_CLASSIFICATION, ext)) {
      classification = EXT_CLASSIFICATION[ext] ?? null;
      formatConfidence = "inferred";
    } else if (classifyExtendedExtension(ext)) {
      classification = classifyExtendedExtension(ext);
      formatConfidence = "inferred";
    } else if (rawMime === "image/svg") {
      classification = { format: "svg", category: "vector" };
      formatConfidence = "inferred";
    }
  }

  if (!classification) return null;

  const size = observedHarSize(response);
  const startedAt =
    typeof entry.startedDateTime === "string"
      ? Date.parse(entry.startedDateTime)
      : Number.NaN;

  if (!Number.isFinite(startedAt)) return null;

  return {
    ...classification,
    url: url.href,
    name: assetFilename(url, classification.format),
    mime: rawMime.slice(0, 128),
    size,
    status: response.status,
    startedAt,
    formatConfidence,
    read: (entry.getContent as NetworkImage["read"]).bind(value),
  };
}

export function networkAmbiguousCandidate(value: unknown): NetworkImage | null {
  const entry = record(value);
  const request = record(entry.request);
  const response = record(entry.response);
  const content = record(response.content);

  if (
    request.method !== "GET" ||
    typeof request.url !== "string" ||
    request.url.length > 8192 ||
    typeof response.status !== "number" ||
    ((response.status < 200 || response.status >= 300) &&
      response.status !== 304) ||
    response.status === 206 ||
    typeof content.mimeType !== "string" ||
    typeof entry.getContent !== "function"
  ) {
    return null;
  }
  if (!isAmbiguousImageMime(content.mimeType)) return null;

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    return null;
  }
  url.hash = "";
  const size = observedHarSize(response);
  const startedAt =
    typeof entry.startedDateTime === "string"
      ? Date.parse(entry.startedDateTime)
      : Number.NaN;
  if (!Number.isFinite(startedAt)) return null;

  return {
    format: "unknown",
    category: "image",
    url: url.href,
    name: assetFilename(url, "unknown"),
    mime: content.mimeType.slice(0, 128),
    size,
    status: response.status,
    startedAt,
    formatConfidence: "inferred",
    read: (entry.getContent as NetworkImage["read"]).bind(value),
  };
}

export function networkBinaryBufferCandidate(
  value: unknown,
): NetworkBinaryBuffer | null {
  const entry = record(value);
  const request = record(entry.request);
  const response = record(entry.response);
  const content = record(response.content);

  if (
    request.method !== "GET" ||
    typeof request.url !== "string" ||
    request.url.length > 8192 ||
    typeof response.status !== "number" ||
    ((response.status < 200 || response.status >= 300) &&
      response.status !== 304) ||
    response.status === 206 ||
    typeof content.mimeType !== "string" ||
    typeof entry.getContent !== "function"
  ) {
    return null;
  }

  const rawMime = content.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    rawMime !== "" &&
    rawMime !== "application/octet-stream" &&
    rawMime !== "application/binary" &&
    rawMime !== "binary/octet-stream"
  ) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    !url.pathname.toLowerCase().endsWith(".bin")
  ) {
    return null;
  }
  url.hash = "";
  const size = observedHarSize(response);
  if (size !== null && size < 0) return null;
  const startedAt =
    typeof entry.startedDateTime === "string"
      ? Date.parse(entry.startedDateTime)
      : Number.NaN;
  if (!Number.isFinite(startedAt)) return null;

  return {
    url: url.href,
    name: sanitizeLeafFilename(url.pathname.split("/").pop() || "buffer.bin"),
    size,
    startedAt,
    read: (entry.getContent as NetworkBinaryBuffer["read"]).bind(value),
  };
}

export function canReadAsset(
  asset: Pick<Asset, "size"> &
    Partial<Pick<Asset, "readable" | "format" | "category" | "mediaStatus">>,
): boolean {
  if (
    asset.mediaStatus ||
    (asset.category && isMediaCategory(asset.category)) ||
    (asset.format && isMediaFormat(asset.format))
  )
    return false;
  if (asset.readable !== undefined) return asset.readable;
  return asset.size === null || asset.size > 0;
}
