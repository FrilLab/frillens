import type { Asset, AssetCategory } from "../../types/asset";
import { canShowAssetInSafeMode } from "./asset-trust";
import { ALL_DISCOVERY_GROUPS, discoveryFlags } from "./discovery-scope";
import { isSpecializedTextureFormat } from "./texture-classification";

export type AssetFilter =
  | "all"
  | "texture"
  | "materials"
  | "sequences"
  // A design resource with its own pipeline; it never matches a binary asset.
  | "colors"
  | AssetCategory;

export function matchesAssetFilter(asset: Asset, filter: AssetFilter): boolean {
  return (
    filter === "all" ||
    asset.category === filter ||
    (filter === "texture" &&
      (isSpecializedTextureFormat(asset.format) ||
        (asset.category === "image" &&
          (Boolean(asset.textureUsage?.length) ||
            Boolean(asset.semantic?.isTexture)))))
  );
}

/** Scope controls which category controls can exist, independently of results. */
export function allowedAssetFilters(
  mask: number,
  hasColors = false,
): ReadonlySet<AssetFilter> {
  const flags = discoveryFlags(mask);
  const allowed = new Set<AssetFilter>(["all"]);
  if (flags.images) {
    allowed.add("image");
    allowed.add("animation");
    allowed.add("vector");
    allowed.add("sequences");
  }
  if (flags.models) {
    allowed.add("model");
    allowed.add("texture");
    allowed.add("materials");
  }
  if (flags.fonts) allowed.add("font");
  // Colors follow detection itself, not the binary asset scope.
  if (hasColors) allowed.add("colors");
  return allowed;
}

/** Search narrows results, not the availability of asset categories. */
export function availableAssetFilters(
  assets: readonly Asset[],
  safeMode: boolean,
  hasSequences = false,
  hasMaterials = false,
  mask = ALL_DISCOVERY_GROUPS,
  hasColors = false,
): ReadonlySet<AssetFilter> {
  const available = new Set<AssetFilter>(["all"]);
  if (hasColors) available.add("colors");
  if (hasSequences) available.add("sequences");
  if (hasMaterials) available.add("materials");
  for (const asset of assets) {
    if (safeMode && !canShowAssetInSafeMode(asset)) continue;
    available.add(asset.category);
    if (matchesAssetFilter(asset, "texture")) available.add("texture");
  }
  const allowed = allowedAssetFilters(mask, hasColors);
  return new Set([...available].filter((key) => allowed.has(key)));
}

/** Compact mode omits empty categories; neither mode shows excluded scopes. */
export function visibleAssetFilters<T extends { key: AssetFilter }>(
  filters: readonly T[],
  available: ReadonlySet<AssetFilter>,
  expanded: boolean,
  allowed = allowedAssetFilters(ALL_DISCOVERY_GROUPS),
): readonly T[] {
  return filters.filter(
    ({ key }) => allowed.has(key) && (expanded || available.has(key)),
  );
}
