import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";
import { canAutoVerifyFont } from "./font-thumbnail";
import { canReadAsset } from "./resource";

export function canAutoThumbnail(asset: Asset): boolean {
  if (asset.declaredImage) return false;
  if (asset.category === "font") return canAutoVerifyFont(asset, true);
  const size = asset.size ?? asset.observedSize;
  return (
    (asset.category === "model" ||
      asset.format === "hdr" ||
      asset.format === "ktx2") &&
    (size === undefined || size === null
      ? asset.observedCdnAdvanced === true ||
        asset.sources.some((s) => s === "dom" || s === "blob" || s === "file")
      : Number.isSafeInteger(size) && size > 0) &&
    (asset.status === undefined ||
      asset.status === "loading" ||
      asset.status === "ready") &&
    canReadAsset(asset) &&
    !asset.diagnostic &&
    assetTrust(asset) !== "unsafe"
  );
}

// Asset IDs are allocated monotonically by the view's session. Clearing the
// session also clears the store. The suffix versions the rendering settings.
export function thumbnailKey(asset: Asset) {
  const kind = asset.category === "font" ? "font" : asset.format;
  return `${asset.id}:${asset.revision ?? 0}:${kind}:192x112-v1`;
}
