import type { Asset } from "../../types/asset";

export function isAdvancedAsset(asset: Pick<Asset, "format" | "category">) {
  return (
    asset.category === "model" ||
    asset.category === "font" ||
    asset.format === "ktx2" ||
    asset.format === "hdr"
  );
}
