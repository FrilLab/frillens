import type { Asset } from "../../types/asset";
import { httpUrl } from "../runtime/resource-bridge";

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

export interface AssetSourceDetails {
  url: string | null;
  mime?: string;
  httpStatus?: number;
}

export function assetSourceDetails(
  asset: Asset,
  url: string | null,
  recorded?: { mime: string; status: number },
): AssetSourceDetails {
  const attempts = [...(asset.acquisition ?? [])].reverse();
  const mime = attempts.find((attempt) => attempt.mime)?.mime ?? recorded?.mime;
  const status =
    attempts.find((attempt) => attempt.httpStatus)?.httpStatus ??
    recorded?.status;
  return {
    url: httpUrl(url)?.href ?? null,
    ...(mime ? { mime } : {}),
    ...(status ? { httpStatus: status } : {}),
  };
}

export function aspectRatio(width: number, height: number): string | null {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  let a = width;
  let b = height;
  while (b) {
    [a, b] = [b, a % b];
  }
  return `${width / a}:${height / a}`;
}

/** Search the file name only, never send its source URL or query parameters. */
export function googleImageSearchUrl(name: string): string {
  const url = new URL("https://www.google.com/search");
  url.searchParams.set("tbm", "isch");
  url.searchParams.set("q", name.slice(0, 100));
  return url.href;
}
