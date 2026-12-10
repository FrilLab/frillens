import {
  discoveryMetadataFits,
  MAX_DISCOVERY_ASSETS,
} from "../assets/discovery-budget";
import { httpUrl } from "./http-url";

export interface ResourceMetadata {
  url: string;
  observedSize?: number;
  mime?: string;
}

/** Project only bounded, advisory response-body metadata, never headers. */
export function parseResourceMetadataList(value: unknown): ResourceMetadata[] {
  if (!Array.isArray(value)) return [];
  const records = new Map<string, ResourceMetadata>();
  let chars = 0;
  for (const item of value.slice(0, MAX_DISCOVERY_ASSETS)) {
    const record =
      typeof item === "object" && item !== null
        ? (item as Record<string, unknown>)
        : null;
    const url = httpUrl(record ? record.url : item)?.href;
    if (
      !url ||
      records.has(url) ||
      !discoveryMetadataFits(records.size + 1, chars + url.length)
    )
      continue;
    const size = record?.observedSize;
    const mime =
      typeof record?.mime === "string"
        ? record.mime.split(";", 1)[0]?.trim().toLowerCase()
        : undefined;
    records.set(url, {
      url,
      ...(typeof size === "number" && Number.isSafeInteger(size) && size > 0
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
