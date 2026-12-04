import { classifyAssetMimeType } from "../assets/classify";
import {
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_MEDIA_BYTES,
} from "../assets/resource";

export const BRIDGE_PORT = "frillens-recorded-resources";
export const BRIDGE_MESSAGE = "frillens-recorded-request";
export const MAX_BODY_CHARS = Math.ceil(MAX_ASSET_BYTES / 3) * 4;
export const MAX_MEDIA_BODY_CHARS = Math.ceil(MAX_MEDIA_BYTES / 3) * 4;

export interface ResourceRequest {
  tabId: number;
  origin: string;
  timeOrigin: number;
  action: "list" | "read";
  url?: string;
  media?: true;
  font?: true;
}

export interface ResourceBody {
  body?: string;
  mime?: string;
  reason?: string;
}

export function httpUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return null;
    }
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function parseResourceRequest(value: unknown): ResourceRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  const origin = httpUrl(data.origin)?.origin;
  if (
    !origin ||
    origin !== data.origin ||
    typeof data.tabId !== "number" ||
    !Number.isSafeInteger(data.tabId) ||
    data.tabId < 0 ||
    typeof data.timeOrigin !== "number" ||
    !Number.isFinite(data.timeOrigin) ||
    data.timeOrigin <= 0 ||
    (data.action !== "list" && data.action !== "read")
  ) {
    return null;
  }
  const url = data.action === "read" ? httpUrl(data.url)?.href : undefined;
  if (data.action === "read" && !url) return null;
  if (data.media === true && data.font === true) return null;
  return {
    tabId: data.tabId,
    origin,
    timeOrigin: data.timeOrigin,
    action: data.action,
    ...(url ? { url } : {}),
    ...(url && data.media === true ? { media: true as const } : {}),
    ...(url && data.font === true ? { font: true as const } : {}),
  };
}

export function parseResourceList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const urls = new Set<string>();
  let chars = 0;
  for (const item of value.slice(0, MAX_ASSETS)) {
    const url = httpUrl(item)?.href;
    if (!url || urls.has(url) || chars + url.length > 524288) continue;
    urls.add(url);
    chars += url.length;
  }
  return [...urls];
}

export interface RecordedResourceMetadata {
  url: string;
  observedSize?: number;
  mime?: string;
}

/** Project only bounded, advisory response-body metadata, never headers. */
export function parseResourceMetadataList(
  value: unknown,
): RecordedResourceMetadata[] {
  if (!Array.isArray(value)) return [];
  const records = new Map<string, RecordedResourceMetadata>();
  let chars = 0;
  for (const item of value.slice(0, MAX_ASSETS)) {
    const record =
      typeof item === "object" && item !== null
        ? (item as Record<string, unknown>)
        : null;
    const url = httpUrl(record ? record.url : item)?.href;
    if (!url || records.has(url) || chars + url.length > 524288) continue;
    const size = record?.observedSize;
    const mime =
      typeof record?.mime === "string"
        ? record.mime.split(";", 1)[0]?.trim().toLowerCase()
        : undefined;
    records.set(url, {
      url,
      ...(typeof size === "number" &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      size <= 1024 * 1024 * 1024
        ? { observedSize: size }
        : {}),
      ...(mime &&
      mime.length <= 128 &&
      /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)
        ? { mime }
        : {}),
    });
    chars += url.length;
  }
  return [...records.values()];
}

export function parseResourceBody(
  value: unknown,
  media = false,
  font = false,
): ResourceBody | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  if (
    typeof data.body !== "string" ||
    !data.body ||
    data.body.length > (media ? MAX_MEDIA_BODY_CHARS : MAX_BODY_CHARS) ||
    typeof data.mime !== "string" ||
    data.mime.length > 128
  ) {
    return null;
  }
  const category = classifyAssetMimeType(data.mime)?.category;
  if (media && category !== "video" && category !== "audio") return null;
  if (font && (media || category !== "font")) return null;
  if (!media && (category === "video" || category === "audio")) return null;
  return { body: data.body, mime: data.mime };
}

export async function requestRecordedResource(
  request: ResourceRequest,
): Promise<unknown> {
  try {
    return await chrome.runtime.sendMessage({
      type: BRIDGE_MESSAGE,
      request,
    });
  } catch {
    return null;
  }
}

export function hostPermissionPattern(value: string): string | null {
  const url = httpUrl(value);
  return url ? `${url.protocol}//${url.hostname}/*` : null;
}
