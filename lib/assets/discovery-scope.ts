import type { AssetClassification } from "../../types/asset";
import { isSpecializedTextureFormat } from "./texture-classification";

/** Bit flags passed as plain data to the self-contained isolated scanners. */
export const ALL_DISCOVERY_GROUPS = 13;
// Legacy preference key, cleared when a new inspection starts.
export const DISCOVERY_PREFERENCE_KEY = "quick-discovery-preference";

export function validDiscoveryMask(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= ALL_DISCOVERY_GROUPS &&
    (value & ALL_DISCOVERY_GROUPS) === value
  );
}

export function discoveryScopeKey(tabId: number): string {
  return `quick-discovery-scope:${tabId}`;
}

export function discoveryFlags(mask: number) {
  return {
    images: Boolean(mask & 1),
    media: false,
    models: Boolean(mask & 4),
    fonts: Boolean(mask & 8),
  };
}

export async function readDiscoveryMask(tabId: number): Promise<number> {
  const key = discoveryScopeKey(tabId);
  const values = await chrome.storage?.session?.get(key);
  const value = values?.[key];
  if (value === undefined) return ALL_DISCOVERY_GROUPS;
  // Preserve a previously authorized active tab scope until OFF.
  // A legacy media-only scope falls back to all supported categories.
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 15
  ) {
    return value & ALL_DISCOVERY_GROUPS || ALL_DISCOVERY_GROUPS;
  }
  throw new Error("Invalid discovery scope");
}

export function allowsDiscoveryClassification(
  mask: number,
  classification?: AssetClassification | null,
): boolean {
  const flags = discoveryFlags(mask);
  if (classification?.category === "font") return flags.fonts;
  if (
    classification?.category === "video" ||
    classification?.category === "audio"
  )
    return false;
  if (
    classification?.category === "model" ||
    (classification && isSpecializedTextureFormat(classification.format))
  )
    return flags.models;
  return flags.images;
}

export function didDiscoveryScopeChange(
  changes: Record<string, chrome.storage.StorageChange>,
  tabId: number,
): boolean {
  const change = changes[discoveryScopeKey(tabId)];
  return !!change && change.oldValue !== change.newValue;
}
