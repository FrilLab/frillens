import type { Asset } from "../../types/asset";
import { httpUrl } from "../runtime/resource-bridge";
import { assetTrust } from "./asset-trust";
import { extendedFormat } from "./extended-formats";
import { isMediaCategory, isMediaFile } from "./media";
import {
  assetFilename,
  maxBytesForFormat,
  sanitizeLeafFilename,
} from "./resource";
import { SvgStageError } from "./svg/types";

export function canPreviewNative(asset: Asset): boolean {
  if (
    extendedFormat(asset.format) ||
    asset.category === "model" ||
    asset.category === "font" ||
    asset.format === "ktx2" ||
    asset.format === "hdr"
  )
    return false;
  const { width, height } = asset.dimensions ?? { width: 0, height: 0 };
  return (
    (asset.status !== "size_limit_exceeded" ||
      isMediaCategory(asset.category)) &&
    (asset.size === null ||
      isMediaCategory(asset.category) ||
      asset.size <= maxBytesForFormat(asset.format)) &&
    width <= 16_384 &&
    height <= 16_384 &&
    width * height <= 40_000_000 &&
    !["cyclic_reference", "reference_expansion_exceeded"].includes(
      asset.diagnostic?.reason ?? "",
    )
  );
}

export function canDownloadUnverifiedImage(asset: Asset): boolean {
  return (
    canPreviewNative(asset) &&
    ["image", "animation", "vector"].includes(asset.category) &&
    !["ktx2", "hdr"].includes(asset.format) &&
    !["invalid_svg", "export_restricted", "size_limit_exceeded"].includes(
      asset.status ?? "",
    ) &&
    asset.diagnostic?.stage !== "sanitization" &&
    !asset.diagnostic?.reason.startsWith("sanitized:")
  );
}

/** Browser-native media saves do not buffer the whole file in the extension. */
export function canDownloadUnverifiedMedia(
  asset: Asset,
  source: unknown,
): boolean {
  const url = httpUrl(source);
  if (!url || !isMediaCategory(asset.category) || !isMediaFile(asset.format))
    return false;
  if (asset.mediaStatus || assetTrust(asset) === "unsafe") return false;
  if (
    asset.status &&
    !["ready", "loading", "source_unavailable", "size_limit_exceeded"].includes(
      asset.status,
    )
  )
    return false;
  const reason = asset.diagnostic?.reason ?? "";
  if (
    /^(?:http_status_|redirect_requires|permission_revoked|origin_not_allowed|document_changed)/.test(
      reason,
    )
  )
    return false;
  const ext = url.pathname.split(".").pop()?.toLowerCase();
  return ext === asset.format || (asset.format === "ogg" && ext === "opus");
}

export function canDownloadUnverifiedOriginal(asset: Asset, source: unknown) {
  const definition = extendedFormat(asset.format);
  if (definition) {
    const url = httpUrl(source);
    const ext = url?.pathname.split(".").pop()?.toLowerCase();
    return Boolean(
      url &&
        ext &&
        definition.extensions.includes(ext) &&
        !asset.mediaStatus &&
        assetTrust(asset) !== "unsafe" &&
        !["invalid_svg", "export_restricted"].includes(asset.status ?? "") &&
        !["invalid_svg", "export_restricted"].includes(
          asset.diagnostic?.status ?? "",
        ) &&
        !/^(?:http_status_|redirect_requires|permission_revoked|origin_not_allowed|document_changed)/.test(
          asset.diagnostic?.reason ?? "",
        ),
    );
  }
  return isMediaCategory(asset.category)
    ? canDownloadUnverifiedMedia(asset, source)
    : canDownloadUnverifiedImage(asset);
}

export async function requestImageDownload(
  value: string,
  asset?: Asset,
): Promise<number> {
  const url = httpUrl(value);
  if (!url) throw new Error("unavailable");
  const filename = sanitizeLeafFilename(url.pathname.split("/").pop() ?? "");
  const media = asset && isMediaCategory(asset.category);
  const extended = asset && extendedFormat(asset.format);
  if (
    asset &&
    (media || extended) &&
    !canDownloadUnverifiedOriginal(asset, url.href)
  )
    throw new Error("unavailable");
  try {
    return await chrome.downloads.download({
      url: url.href,
      filename:
        (media || extended) && asset
          ? assetFilename(url, asset.format)
          : /\.(?:png|apng|jpe?g|webp|avif|gif|svg|bmp|ico)$/i.test(filename)
            ? filename
            : `${filename.slice(0, 90)}.download`,
      conflictAction: "uniquify",
    });
  } catch {
    throw new SvgStageError(
      "downloadFailed",
      "download_initiation",
      "source_unavailable",
      "browser_download_request_failed",
    );
  }
}

export function watchImageDownload(
  id: number,
  onResult: (result: "complete" | "interrupted") => void,
): () => void {
  let listening = true;
  if (!chrome.downloads.onChanged || !chrome.downloads.search) return () => {};

  function stop() {
    if (!listening) return;
    listening = false;
    chrome.downloads.onChanged.removeListener(changed);
  }

  function settle(state: string | undefined) {
    if (!listening || (state !== "complete" && state !== "interrupted")) return;
    stop();
    onResult(state);
  }

  function changed(delta: chrome.downloads.DownloadDelta) {
    if (delta.id === id) settle(delta.state?.current);
  }

  chrome.downloads.onChanged.addListener(changed);
  // A small, cached file can finish before download() returns its ID.
  void chrome.downloads
    .search({ id })
    .then(([item]) => {
      settle(item?.state);
    })
    .catch(() => {});
  return stop;
}

/** Monitor only our own requested download; never accept browser warnings. */
export function waitForDownloadCompletion(
  id: number,
  signal: AbortSignal,
  timeoutMs = 120_000,
  cancelOnAbort = true,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (cancelOnAbort) abort();
      else finish(new Error("download_status_timeout"));
    }, timeoutMs);

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      chrome.downloads.onChanged.removeListener(changed);
      if (error) reject(error);
      else resolve();
    }

    function abort() {
      if (settled) return;
      // Only cancel the ID returned by our own download request.
      if (cancelOnAbort) void chrome.downloads.cancel(id).catch(() => {});
      finish(new Error("download_cancelled"));
    }

    function settle(state: string | undefined) {
      if (state === "complete") finish();
      if (state === "interrupted") finish(new Error("download_interrupted"));
    }

    function changed(delta: chrome.downloads.DownloadDelta) {
      if (delta.id === id) settle(delta.state?.current);
    }

    chrome.downloads.onChanged.addListener(changed);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    // A local Blob can complete before the download promise returns.
    void chrome.downloads
      .search({ id })
      .then(([item]) => settle(item?.state))
      .catch(() => {});
  });
}
