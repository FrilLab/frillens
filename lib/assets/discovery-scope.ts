import type { AssetClassification } from "../../types/asset";
import { isSpecializedTextureFormat } from "./texture-classification";

/** Bit flags passed as plain data to the self-contained isolated scanners. */
export const DISCOVERY_GROUPS = [
  { bit: 1, label: "detectionScopeImages" },
  { bit: 2, label: "detectionScopeMedia" },
  { bit: 4, label: "detectionScopeModels" },
  { bit: 8, label: "detectionScopeFonts" },
] as const;
export const ALL_DISCOVERY_GROUPS = 15;
export const DISCOVERY_PREFERENCE_KEY = "quick-discovery-preference";

export function validDiscoveryMask(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= ALL_DISCOVERY_GROUPS
  );
}

export function discoveryScopeKey(tabId: number): string {
  return `quick-discovery-scope:${tabId}`;
}

export function discoveryFlags(mask: number) {
  return {
    images: Boolean(mask & 1),
    media: Boolean(mask & 2),
    models: Boolean(mask & 4),
    fonts: Boolean(mask & 8),
  };
}

export async function readDiscoveryMask(tabId?: number): Promise<number> {
  const key =
    tabId === undefined ? DISCOVERY_PREFERENCE_KEY : discoveryScopeKey(tabId);
  const values = await chrome.storage?.session?.get(key);
  const value = values?.[key];
  if (value === undefined) return ALL_DISCOVERY_GROUPS;
  if (!validDiscoveryMask(value)) throw new Error("Invalid discovery scope");
  return value;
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
    return flags.media;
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
