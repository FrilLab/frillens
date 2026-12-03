import type { Asset } from "../../types/asset";
import { httpUrl } from "../runtime/resource-bridge";
import { maxBytesForFormat, sanitizeLeafFilename } from "./resource";
import { SvgStageError } from "./svg/types";

export function canPreviewNative(asset: Asset): boolean {
  const { width, height } = asset.dimensions ?? { width: 0, height: 0 };
  return (
    asset.status !== "size_limit_exceeded" &&
    (asset.size === null ||
      asset.category === "video" ||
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

export async function requestImageDownload(value: string): Promise<number> {
  const url = httpUrl(value);
  if (!url) throw new Error("unavailable");
  const filename = sanitizeLeafFilename(url.pathname.split("/").pop() ?? "");
  try {
    return await chrome.downloads.download({
      url: url.href,
      filename: /\.(?:png|apng|jpe?g|webp|avif|gif|svg|bmp|ico)$/i.test(
        filename,
      )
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
  const timer = setTimeout(stop, 60_000);

  function stop() {
    if (!listening) return;
    listening = false;
    clearTimeout(timer);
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
