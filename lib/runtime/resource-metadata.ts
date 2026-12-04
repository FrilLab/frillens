import type { RecordedResourceMetadata } from "../../types/recorded-resource";
import { MAX_ASSETS } from "../assets/resource";
import { httpUrl } from "./http-url";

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
