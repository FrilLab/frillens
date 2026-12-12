import type { Asset } from "../../types/asset";
import { assetAllowedInMode } from "./batch";
import { discoveryFlags } from "./discovery-scope";
import { groupImageSequences } from "./image-sequence";
import { groupMaterialAssets } from "./material-group";
import type { PopupSession } from "./popup-state";

export function scopedSequences(
  session: PopupSession,
  assets: Asset[],
  safeMode: boolean,
  mask: number,
) {
  if (!discoveryFlags(mask).images) return [];
  return groupImageSequences(
    assets.flatMap((asset) => {
      if (!assetAllowedInMode(asset, safeMode)) return [];
      const source = session.sequenceSource(asset);
      return source ? [source] : [];
    }),
  );
}

export function scopedMaterialGroups(
  session: PopupSession,
  assets: Asset[],
  safeMode: boolean,
  mask: number,
) {
  const flags = discoveryFlags(mask);
  if (!flags.images && !flags.models) return [];
  const groups = groupMaterialAssets(
    assets
      .filter((asset) => !asset.declaredImage)
      .map((asset) => {
        const url = session.sourceDetails(asset)?.url;
        const domContext = session.domContext(asset.id);
        return {
          asset,
          ...(url ? { url } : {}),
          ...(domContext ? { domContext } : {}),
        };
      }),
  );
  if (!safeMode) return groups;
  const verified = new Set(
    assets
      .filter((asset) => assetAllowedInMode(asset, true))
      .map(({ id }) => id),
  );
  return groups.filter(
    (group) =>
      group.maps.every((map) => verified.has(map.assetId)) &&
      (group.previewAssetIds ?? []).every((id) => verified.has(id)),
  );
}
