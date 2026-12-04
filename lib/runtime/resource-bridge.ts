import type {
  ResourceBody,
  ResourceRequest,
} from "../../types/recorded-resource";
import { classifyAssetMimeType } from "../assets/classify";
import {
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_MEDIA_BYTES,
} from "../assets/resource";
import { httpUrl } from "./http-url";

export const BRIDGE_PORT = "frillens-recorded-resources";
export const BRIDGE_MESSAGE = "frillens-recorded-request";
export const MAX_BODY_CHARS = Math.ceil(MAX_ASSET_BYTES / 3) * 4;
export const MAX_MEDIA_BODY_CHARS = Math.ceil(MAX_MEDIA_BYTES / 3) * 4;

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
  const scope = { tabId: data.tabId, origin, timeOrigin: data.timeOrigin };
  return url
    ? {
        ...scope,
        action: "read",
        url,
        ...(data.media === true ? { media: true as const } : {}),
        ...(data.font === true ? { font: true as const } : {}),
      }
    : { ...scope, action: "list" };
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
