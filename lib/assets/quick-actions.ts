import type { Asset } from "../../types/asset";
import { httpUrl } from "../runtime/http-url";
import { assetTrust, diagnosticTrust, trustReason } from "./asset-trust";
import { prepareAssetExport } from "./export";
import { extendedFormat } from "./extended-formats";
import { imageFormat } from "./local";
import { isMediaAsset, isMediaUrl } from "./media";
import { googleLensSearchUrl } from "./metadata";
import { isDownloadBlockedByPolicy } from "./native-download";
import { SvgStageError } from "./svg/types";

type Read = Parameters<typeof prepareAssetExport>[1];
type InspectSvg = Parameters<typeof prepareAssetExport>[2];

export function supportsImageActions(asset: Asset): boolean {
  return (
    !isMediaAsset(asset) &&
    !asset.mediaStatus &&
    ["image", "animation", "vector"].includes(asset.category) &&
    !["ktx2", "hdr"].includes(asset.format) &&
    !extendedFormat(asset.format)
  );
}

export function originalTabBlockReason(
  asset: Asset,
  source: unknown,
): string | null {
  if (
    isDownloadBlockedByPolicy(asset) ||
    asset.status === "invalid_svg" ||
    asset.status === "export_restricted" ||
    asset.diagnostic?.status === "invalid_svg" ||
    asset.diagnostic?.status === "export_restricted" ||
    asset.diagnostic?.stage === "security_validation"
  )
    return trustReason(asset);
  if (asset.mediaStatus) return `media_${asset.mediaStatus}`;
  const url = httpUrl(source);
  if (isMediaAsset(asset) || (url && isMediaUrl(url)))
    return "trustUnavailableReason";
  return url ? null : "detailNoSourceUrl";
}

export function originalTabUrl(asset: Asset, source: unknown): string | null {
  return originalTabBlockReason(asset, source)
    ? null
    : (httpUrl(source)?.href ?? null);
}

export function openOriginalTab(asset: Asset, source: unknown) {
  const url = originalTabUrl(asset, source);
  if (!url) return Promise.resolve();
  if (
    (assetTrust(asset) !== "verified" || asset.format === "svg") &&
    !window.confirm(chrome.i18n.getMessage("detailOpenSourceConfirm"))
  ) {
    return Promise.resolve();
  }
  return chrome.tabs.create({ url }).then(() => {});
}

export function openLensTab(source: string | null) {
  const url = googleLensSearchUrl(source);
  const key = url ? "detailLensConfirm" : "detailLensManual";
  const submitted = url ? new URL(url).searchParams.get("url") : null;
  const message = chrome.i18n.getMessage(key);
  if (!window.confirm(submitted ? `${message}\n\n${submitted}` : message))
    return Promise.resolve();
  return chrome.tabs
    .create({ url: url ?? "https://images.google.com/" })
    .then(() => {});
}

export function allowQuickNativeFallback(
  asset: Asset,
  error: unknown,
): boolean {
  return (
    !isMediaAsset(asset) &&
    !asset.mediaStatus &&
    !isDownloadBlockedByPolicy(asset) &&
    !(
      error instanceof SvgStageError &&
      (diagnosticTrust(error.diagnostic) === "unsafe" ||
        ["invalid_svg", "export_restricted"].includes(
          error.diagnostic.status,
        ) ||
        error.diagnostic.status === "size_limit_exceeded")
    )
  );
}

/** Copy a bounded, validated PNG snapshot, not the low-resolution tile. */
export async function prepareClipboardImage(
  asset: Asset,
  read: Read,
  inspectSvg: InspectSvg,
  signal: AbortSignal,
): Promise<Blob> {
  const prepared = await prepareAssetExport(asset, read, inspectSvg);
  signal.throwIfAborted();
  if (!imageFormat(prepared.blob.type)) throw new Error("unsupported");
  const url = URL.createObjectURL(prepared.blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    const scale = Math.min(
      1,
      2048 / image.naturalWidth,
      2048 / image.naturalHeight,
    );
    if (!Number.isFinite(scale) || scale <= 0)
      throw new Error("invalid dimensions");
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("unavailable");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("unavailable"));
      }, "image/png");
    });
    signal.throwIfAborted();
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Retain the user gesture by passing a promised PNG directly to ClipboardItem. */
export async function copyAssetImage(
  asset: Asset,
  read: Read,
  inspectSvg: InspectSvg,
  signal: AbortSignal,
): Promise<void> {
  const png = prepareClipboardImage(asset, read, inspectSvg, signal);
  void png.catch(() => {});
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
