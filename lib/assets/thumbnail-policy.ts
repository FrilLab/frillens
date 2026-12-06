import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";
import { canAutoVerifyFont } from "./font-thumbnail";
import { canReadAsset, MAX_ASSET_BYTES } from "./resource";

export function canAutoThumbnail(asset: Asset): boolean {
  if (asset.category === "font") return canAutoVerifyFont(asset, true);
  const size = asset.size ?? asset.observedSize;
  return (
    (asset.category === "model" ||
      asset.format === "hdr" ||
      asset.format === "ktx2") &&
    (size === undefined || size === null
      ? asset.observedCdnAdvanced === true
      : Number.isSafeInteger(size) && size > 0 && size <= MAX_ASSET_BYTES) &&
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
  return `${asset.id}:${asset.revision ?? 0}:${asset.format}:192x112-v1`;
}
