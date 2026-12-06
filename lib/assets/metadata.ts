import type { Asset } from "../../types/asset";
import { httpUrl } from "../runtime/http-url";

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

/** Only submit an observed URL after explicit consent. Never upload bytes. */
export function googleLensSearchUrl(source: string | null): string | null {
  const image = httpUrl(source);
  if (!image) return null;
  const host = image.hostname.toLowerCase().replace(/\.$/, "");
  // Avoid sending local hosts, IP addresses, or signed/authenticated URLs.
  if (
    !host.includes(".") ||
    /(?:^|\.)(?:localhost|local|internal|lan|test|invalid|home|onion)$/.test(
      host,
    ) ||
    /^[\d.]+$/.test(host) ||
    host.includes(":") ||
    [...image.searchParams.keys()].some((key) =>
      /token|signature|credential|authorization|auth|secret|password|api[_-]?key|^key$|^sig$|^x-amz-|^x-goog-|^sas$|^sv$|^se$|^sp$|^sr$/i.test(
        key,
      ),
    )
  ) {
    return null;
  }
  const url = new URL("https://lens.google.com/uploadbyurl");
  url.searchParams.set("url", image.href);
  return url.href;
}

export function formatMediaDuration(seconds: number): string {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const remainder = String(whole % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}`
    : `${minutes}:${remainder}`;
}

export function assetMetadata(asset: Asset, dimensions?: string) {
  const format = asset.format === "unknown" ? "—" : asset.format.toUpperCase();
  const pixels =
    dimensions ||
    (asset.dimensions
      ? `${asset.dimensions.width} × ${asset.dimensions.height}`
      : "");
  const size = displayAssetSize(asset);
  const bytes = size === null ? "—" : formatAssetBytes(size);
  if (asset.category === "model") {
    const info = asset.advancedMetadata;
    const geometry =
      info?.kind === "model"
        ? info.triangles === null
          ? `${info.meshes.toLocaleString("en-US")} ${info.meshes === 1 ? "mesh" : "meshes"}`
          : `${info.triangles.toLocaleString("en-US")} tris`
        : "";
    return [format, geometry, size === null ? "" : bytes]
      .filter(Boolean)
      .join(" · ");
  }
  if (asset.category === "audio") {
    return `${format} · ${asset.duration ? formatMediaDuration(asset.duration) : "—"} · ${bytes}`;
  }
  if (asset.format === "hdr" || asset.format === "ktx2")
    return [format, pixels ? `${pixels} px` : "", size === null ? "" : bytes]
      .filter(Boolean)
      .join(" · ");
  return `${format} · ${pixels ? `${pixels} px` : "—"} · ${bytes}`;
}
