import type { Asset, AssetCategory } from "../../types/asset";
import { assetAllowedInMode } from "./batch";
import { isSpecializedTextureFormat } from "./texture-classification";

export type AssetFilter =
  | "all"
  | "texture"
  | "materials"
  | "sequences"
  | AssetCategory;

export function matchesAssetFilter(asset: Asset, filter: AssetFilter): boolean {
  return (
    filter === "all" ||
    asset.category === filter ||
    (filter === "texture" &&
      (isSpecializedTextureFormat(asset.format) ||
        (asset.category === "image" &&
          (Boolean(asset.textureUsage?.length) ||
            Boolean(asset.textureRole) ||
            Boolean(asset.semantic?.isTexture)))))
  );
}

/** Search narrows results, not the availability of asset categories. */
export function availableAssetFilters(
  assets: readonly Asset[],
  safeMode: boolean,
  hasSequences = false,
  hasMaterials = false,
): ReadonlySet<AssetFilter> {
  const available = new Set<AssetFilter>(["all"]);
  if (hasSequences) available.add("sequences");
  if (hasMaterials) available.add("materials");
  for (const asset of assets) {
    if (!assetAllowedInMode(asset, safeMode)) continue;
    available.add(asset.category);
    if (matchesAssetFilter(asset, "texture")) available.add("texture");
  }
  return available;
}
