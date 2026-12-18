import type { Asset, AssetFormat } from "../../types/asset";
import { httpUrl } from "../runtime/http-url";
import { assetTrust, hasStreamValidatedRaster } from "./asset-trust";
import { extendedFormat } from "./extended-formats";
import { isMediaAsset, isMediaUrl } from "./media";
import {
  assetFilename,
  maxBytesForFormat,
  sanitizeLeafFilename,
} from "./resource";
import { SvgStageError } from "./svg/types";

const BLOCKED_DOWNLOAD_REASON =
  /^(?:http_status_|redirect_requires|permission_revoked|origin_not_allowed|document_changed)/;

const ORIGINAL_FORMAT_EXTENSIONS: Partial<Record<AssetFormat, string[]>> = {
  png: ["png", "apng"],
  jpeg: ["jpg", "jpeg", "jpe"],
  webp: ["webp"],
  avif: ["avif"],
  gif: ["gif"],
  svg: ["svg"],
  bmp: ["bmp"],
  ico: ["ico"],
  glb: ["glb"],
  gltf: ["gltf"],
  hdr: ["hdr", "rgbe"],
  ktx2: ["ktx2"],
  ttf: ["ttf"],
  otf: ["otf"],
  woff: ["woff"],
  woff2: ["woff2"],
};

function hasMatchingOriginalExtension(url: URL, format: AssetFormat): boolean {
  const ext = url.pathname.split(".").pop()?.toLowerCase();
  if (!ext) return false;
  const allowed = ORIGINAL_FORMAT_EXTENSIONS[format];
  if (allowed) return allowed.includes(ext);
  return ext === format || (format === "ogg" && ext === "opus");
}

/** Admission/cache exhaustion is not a verdict about the source payload. */
function isSessionReadLimit(asset: Asset): boolean {
  return (
    asset.diagnostic?.stage === "decoding" &&
    asset.diagnostic.status === "size_limit_exceeded" &&
    asset.diagnostic.reason === "session_budget_exceeded"
  );
}

export function isDownloadBlockedByPolicy(asset: Asset): boolean {
  if (
    asset.mediaStatus ||
    asset.originalDownloadState === "restricted" ||
    assetTrust(asset) === "unsafe"
  )
    return true;
  if (
    ["invalid_svg", "export_restricted"].includes(asset.status ?? "") ||
    ["invalid_svg", "export_restricted"].includes(
      asset.diagnostic?.status ?? "",
    )
  ) {
    return true;
  }
  if (
    asset.diagnostic?.stage === "sanitization" ||
    asset.diagnostic?.reason.startsWith("sanitized:")
  ) {
    return true;
  }
  // Acquisition and session read limits may select an explicitly unverified
  // original download. Payload inspection limits cannot be bypassed that way.
  const diagnostic = asset.diagnostic;
  if (
    diagnostic?.status === "size_limit_exceeded" &&
    diagnostic.reason !== "source_bytes_exceeded" &&
    !isSessionReadLimit(asset) &&
    (diagnostic.stage === "decoding" ||
      diagnostic.stage === "xml_parsing" ||
      diagnostic.stage === "security_validation")
  ) {
    return true;
  }
  if (asset.svgDependencyStatus && asset.svgDependencyStatus !== "resolved") {
    return true;
  }
  if (BLOCKED_DOWNLOAD_REASON.test(asset.diagnostic?.reason ?? "")) {
    return true;
  }
  return false;
}

export function canUseNativeDetailPreview(
  asset: Asset,
  loading: boolean,
  hasError: boolean,
): boolean {
  if (!canPreviewNative(asset)) return false;
  return (
    hasStreamValidatedRaster(asset) ||
    (!loading &&
      asset.status === "source_unavailable" &&
      assetTrust(asset) !== "unsafe" &&
      hasError)
  );
}

export function canPreviewNative(asset: Asset): boolean {
  if (
    isMediaAsset(asset) ||
    isDownloadBlockedByPolicy(asset) ||
    // Do not start a native decode while the session is resource-constrained.
    isSessionReadLimit(asset) ||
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
      asset.category === "image" ||
      asset.category === "animation") &&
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
    !isDownloadBlockedByPolicy(asset) &&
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

/**
 * Browser-native original URL downloads for observed HTTP(S) assets do not
 * require thumbnail generation, decoding, or extension-memory buffering.
 * Unverified downloads never claim Verified status.
 */
export function canDownloadUnverifiedOriginal(
  asset: Asset,
  source: unknown,
): boolean {
  const url = httpUrl(source);
  if (
    !url ||
    isMediaAsset(asset) ||
    isMediaUrl(url) ||
    isDownloadBlockedByPolicy(asset)
  )
    return false;
  const definition = extendedFormat(asset.format);
  if (definition) {
    const ext = url.pathname.split(".").pop()?.toLowerCase();
    return Boolean(ext && definition.extensions.includes(ext));
  }
  if (canDownloadUnverifiedImage(asset)) {
    return true;
  }
  // Allow explicit, labeled original URL download for observed HTTP(S)
  // larger images, models (glb/gltf), textures (hdr/ktx2), and fonts that
  // exceed complete-body buffering limits (or CORS-unavailable HDR) with
  // matching filename extensions when not blocked by security/policy.
  if (
    asset.status &&
    !["ready", "loading", "source_unavailable", "size_limit_exceeded"].includes(
      asset.status,
    )
  ) {
    return false;
  }
  const exceedsBufferLimit =
    isSessionReadLimit(asset) ||
    asset.status === "size_limit_exceeded" ||
    (asset.size !== null && asset.size > maxBytesForFormat(asset.format));
  if (
    (asset.category === "model" ||
      asset.category === "font" ||
      asset.format === "ktx2" ||
      ["image", "animation", "vector"].includes(asset.category)) &&
    exceedsBufferLimit
  ) {
    return hasMatchingOriginalExtension(url, asset.format);
  }
  if (
    asset.format === "hdr" &&
    (exceedsBufferLimit || asset.status === "source_unavailable")
  ) {
    return hasMatchingOriginalExtension(url, asset.format);
  }
  return false;
}

export async function requestImageDownload(
  value: string,
  asset: Asset,
): Promise<number> {
  const url = httpUrl(value);
  if (!url || !asset) throw new Error("unavailable");
  const filename = sanitizeLeafFilename(url.pathname.split("/").pop() ?? "");
  if (isMediaAsset(asset) || isMediaUrl(url)) throw new Error("unavailable");
  const extended = extendedFormat(asset.format);
  const advancedOrLarge =
    asset.category === "model" ||
    asset.category === "font" ||
    asset.format === "hdr" ||
    asset.format === "ktx2";
  if (!canDownloadUnverifiedOriginal(asset, url.href))
    throw new Error("unavailable");
  try {
    return await chrome.downloads.download({
      url: url.href,
      filename:
        extended || advancedOrLarge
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

export interface NativeDownloadProgress {
  bytesReceived: number;
  totalBytes?: number;
}

/** Monitor only our own requested download; never accept browser warnings. */
export function waitForDownloadCompletion(
  id: number,
  signal: AbortSignal,
  timeoutMs = 120_000,
  cancelOnAbort = true,
  onProgress?: (progress: NativeDownloadProgress) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (cancelOnAbort) abort();
      else finish(new Error("download_status_timeout"));
    }, timeoutMs);
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let polling = false;

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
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

    function pollProgress() {
      if (settled || polling || !chrome.downloads?.search) return;
      polling = true;
      void chrome.downloads
        .search({ id })
        .then(([item]) => {
          if (settled || !item) return;
          if (onProgress && (item.bytesReceived > 0 || item.totalBytes > 0)) {
            onProgress({
              bytesReceived: Math.max(0, item.bytesReceived || 0),
              ...(item.totalBytes > 0 ? { totalBytes: item.totalBytes } : {}),
            });
          }
          settle(item.state);
        })
        .catch(() => {})
        .finally(() => {
          polling = false;
        });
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
    if (onProgress) {
      pollTimer = setInterval(pollProgress, 750);
    }
    // A local Blob can complete before the download promise returns.
    pollProgress();
  });
}
