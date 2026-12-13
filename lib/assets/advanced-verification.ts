import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";
import { isDownloadBlockedByPolicy } from "./native-download";
import { completeBufferLimitForFormat } from "./processing-policy";
import { canReadAsset } from "./resource";

/** Verification admission is independent of rendering and card visibility.
 * Callers must separately prove the observed source and current document.
 * A strategy is not a trust verdict. */
export function automaticAdvancedStrategy(
  asset: Asset,
  hasGlbStream: boolean,
): "complete" | "stream" | null {
  if (
    !["glb", "gltf", "hdr", "ktx2"].includes(asset.format) ||
    asset.declaredImage ||
    !canReadAsset(asset) ||
    asset.status !== undefined ||
    asset.diagnostic ||
    asset.advancedThumbnailStatus ||
    assetTrust(asset) !== "unverified" ||
    isDownloadBlockedByPolicy(asset)
  )
    return null;
  const size = asset.size ?? asset.observedSize;
  if (size !== null && size !== undefined) {
    if (!Number.isSafeInteger(size) || size <= 0) return null;
    if (size > completeBufferLimitForFormat(asset.format))
      return asset.format === "glb" && hasGlbStream ? "stream" : null;
  }
  // Unknown lengths use the same bounded complete-body reader, not an
  // unlimited read. A confirmed source-size failure may choose GLB streaming.
  return "complete";
}
