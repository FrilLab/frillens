import type { Asset } from "../../types/asset";

/** Observed sizes are advisory and do not affect acquisition limits. */
export function displayAssetSize(asset: Asset): number | null {
  return asset.size ?? asset.observedSize ?? null;
}

export function formatAssetBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes >= 1024 * 1024 ? "MiB" : "KiB";
  const divisor = unit === "MiB" ? 1024 * 1024 : 1024;
  return `${Number((bytes / divisor).toFixed(1))} ${unit}`;
}

export function selectedAssetBytes(assets: readonly Asset[]): string {
  let total = 0;
  let unknown = 0;
  for (const asset of assets) {
    const size = displayAssetSize(asset);
    if (size === null) unknown += 1;
    else total += size;
  }
  if (unknown === 0) return formatAssetBytes(total);
  return total > 0 ? `${formatAssetBytes(total)} + ?` : "?";
}
