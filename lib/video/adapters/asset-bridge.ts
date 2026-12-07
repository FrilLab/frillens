import type { Asset } from "../../../types/asset";
import type { VideoAsset } from "../../../types/video";
import { formatToObservedMime } from "../../assets/media-discovery";
import {
  groupObservedMedia,
  type ObservedMediaRecord,
} from "../discovery/media-grouping";

export { waitForDownloadCompletion } from "../../assets/native-download";
export { TransferRateTracker } from "../../runtime/operation-progress";

/**
 * Adapter bridging FrilLens's existing Asset model into grouped VideoAsset entries.
 *
 * Parallel integration note:
 * When the parallel Asset Processing branch (`mors119/feat-adaptive-asset-processing`)
 * lands its shared `BinarySource` / orthogonal asset state interfaces, this adapter
 * is the single integration point where `VideoAsset` metadata and streaming sources
 * can connect to the shared `BinarySource` abstraction without refactoring `lib/video/`.
 */
export function buildVideoAssetsFromFrilLensAssets(params: {
  assets: readonly Asset[];
  tabId: number;
  pageUrl?: string;
  origin?: string;
  resolveSourceUrl: (asset: Asset) => string | undefined;
}): VideoAsset[] {
  const records: ObservedMediaRecord[] = [];
  for (const asset of params.assets) {
    if (asset.category !== "video" && asset.category !== "audio") continue;
    const url = params.resolveSourceUrl(asset);
    if (!url) continue;
    const contentType =
      asset.observedMime ?? formatToObservedMime(asset.format);
    records.push({
      url,
      tabId: params.tabId,
      pageUrl: params.pageUrl,
      origin: params.origin,
      title: asset.name,
      category: asset.category,
      // Preserve discovered MIME/format metadata for extensionless manifests and media.
      ...(contentType ? { contentType } : {}),
      contentLength:
        asset.format === "hls" || asset.format === "dash"
          ? undefined
          : (asset.size ?? asset.observedSize ?? undefined),
      duration: asset.duration,
      posterUrl: asset.poster,
      dimensions: asset.dimensions,
      hasMediaKeys: asset.mediaStatus === "protected",
      ...(asset.mediaStatus ? { mediaStatus: asset.mediaStatus } : {}),
      linkedAssetId: asset.id,
    });
  }
  return groupObservedMedia(records);
}
