import type { Asset, AssetClassification } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";

export const MAX_ASSETS = 200;
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;
export const MAX_SESSION_MS = 10 * 60 * 1000;

const AMBIGUOUS_SVG_MIMES = new Set([
  "",
  "text/plain",
  "application/xml",
  "text/xml",
  "application/octet-stream",
  "image/svg",
]);

export interface NetworkImage extends AssetClassification {
  url: string;
  name: string;
  size: number | null;
  startedAt: number;
  formatConfidence?: "inferred" | "confirmed";
  read: (callback: (content: string, encoding: string) => void) => void;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function assetFilename(url: URL, format: Asset["format"]): string {
  const last = url.pathname.split("/").pop() || "image";
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {}
  const safe =
    decoded.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "") || "image";
  if (format === "unknown") return safe.slice(0, 100);
  const extension = safe.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  const matches =
    extension === format || (format === "jpeg" && extension === "jpg");
  if (matches && safe.length <= 100) return safe;
  const stem = (safe.replace(/\.[^.]*$/, "") || "image").slice(0, 80);
  return `${stem}.${format === "jpeg" ? "jpg" : format}`;
}

export function networkImage(value: unknown): NetworkImage | null {
  const entry = record(value);
  const request = record(entry.request);
  const response = record(entry.response);
  const content = record(response.content);

  if (
    request.method !== "GET" ||
    typeof request.url !== "string" ||
    request.url.length > 8192 ||
    typeof response.status !== "number" ||
    response.status < 200 ||
    response.status >= 300 ||
    response.status === 206 ||
    typeof content.mimeType !== "string" ||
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

  const rawMime = content.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  let classification = classifyAssetMimeType(content.mimeType);
  let formatConfidence: "inferred" | "confirmed" = "confirmed";

  if (!classification && AMBIGUOUS_SVG_MIMES.has(rawMime)) {
    const ext = url.pathname.split(".").pop()?.toLowerCase();
    if (ext === "svg" || rawMime === "image/svg") {
      classification = { format: "svg", category: "vector" };
      formatConfidence = "inferred";
    }
  }

  if (!classification) return null;

  const size =
    typeof content.size === "number" &&
    Number.isSafeInteger(content.size) &&
    content.size > 0
      ? content.size
      : null;
  const startedAt =
    typeof entry.startedDateTime === "string"
      ? Date.parse(entry.startedDateTime)
      : Number.NaN;

  if (!Number.isFinite(startedAt)) return null;

  return {
    ...classification,
    url: url.href,
    name: assetFilename(url, classification.format),
    size,
    startedAt,
    formatConfidence,
    read: (entry.getContent as NetworkImage["read"]).bind(value),
  };
}

export function canReadAsset(
  asset: Pick<Asset, "size"> & Partial<Pick<Asset, "readable">>,
): boolean {
  return (
    asset.readable ??
    (asset.size !== null && asset.size > 0 && asset.size <= MAX_ASSET_BYTES)
  );
}
