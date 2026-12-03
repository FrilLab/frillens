import {
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
  Lock,
  Search,
} from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { assetTrust } from "../../lib/assets/asset-trust";
import { prepareAssetExport } from "../../lib/assets/export";
import { isMediaCategory } from "../../lib/assets/media";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  allowQuickNativeFallback,
  openLensTab,
  openOriginalTab,
  originalTabBlockReason,
  prepareClipboardImage,
  supportsImageActions,
} from "../../lib/assets/quick-actions";
import { canReadAsset } from "../../lib/assets/resource";
import type { SvgPipelineResult } from "../../lib/assets/svg/types";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function AssetCardActions({
  asset,
  source,
  read,
  inspectSvg,
  canDownloadOriginal,
  downloadOriginal,
  onDownloaded,
  lock,
}: {
  asset: Asset;
  source: string | null;
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  onDownloaded: (id: number) => void;
  lock: RefObject<AbortController | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const own = useRef<AbortController | null>(null);

  useEffect(() => () => own.current?.abort(), []);

  const imageActions = supportsImageActions(asset);
  const media = isMediaCategory(asset.category);
  if (!imageActions && !media) return null;
  const readable = canReadAsset(asset);
  const unsafe = assetTrust(asset) === "unsafe";
  const blockedReason = originalTabBlockReason(asset, source);

  async function run(
    action: (signal: AbortSignal) => Promise<void>,
    success?: string,
  ) {
    if (lock.current) {
      setStatus("quickActionBusy");
      return;
    }
    const controller = new AbortController();
    own.current = controller;
    lock.current = controller;
    setBusy(true);
    setStatus("");
    try {
      await action(controller.signal);
      if (!controller.signal.aborted && success) setStatus(success);
    } catch {
      if (!controller.signal.aborted) setStatus("detailActionFailed");
    } finally {
      if (lock.current === controller) lock.current = null;
      own.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function copy() {
    void run(async (signal) => {
      // Supply the pending Blob immediately to retain the click gesture.
      const png = prepareClipboardImage(asset, read, inspectSvg, signal);
      // Handle rejection even if the clipboard API rejects before consuming it.
      void png.catch(() => {});
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": png }),
      ]);
    }, "quickImageCopied");
  }

  function download() {
    void run(async (signal) => {
      let prepared: Awaited<ReturnType<typeof prepareAssetExport>>;
      try {
        prepared = await prepareAssetExport(asset, read, inspectSvg);
      } catch (error) {
        signal.throwIfAborted();
        if (
          !allowQuickNativeFallback(asset, error) ||
          !canDownloadOriginal(asset)
        ) {
          throw error;
        }
        if (
          !window.confirm(
            msg(media ? "trustMediaNativeConfirm" : "trustNativeConfirm"),
          )
        )
          return;
        const id = await downloadOriginal(asset);
        await waitForDownloadCompletion(
          id,
          signal,
          media ? 30 * 60_000 : undefined,
          !media,
        );
        if (!signal.aborted) onDownloaded(asset.id);
        return;
      }
      signal.throwIfAborted();
      if (
        prepared.mode === "sanitized" &&
        !window.confirm(msg("quickSanitizedConfirm"))
      )
        return;
      const url = URL.createObjectURL(prepared.blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename: prepared.filename,
          conflictAction: "uniquify",
        });
        await waitForDownloadCompletion(id, signal);
        if (!signal.aborted) onDownloaded(asset.id);
      } finally {
        URL.revokeObjectURL(url);
      }
    });
  }

  return (
    <>
      <div className="absolute top-2 right-2 z-10 flex items-center gap-0.5 rounded-sm border border-border bg-background/95 p-0.5 shadow-sm">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={
            unsafe
              ? "size-6 text-red-700 disabled:opacity-100 dark:text-red-400"
              : "size-6"
          }
          disabled={busy || Boolean(blockedReason)}
          aria-label={
            blockedReason ? msg("detailOpenBlocked") : msg("detailOpenSource")
          }
          tooltip={
            blockedReason
              ? `${msg("detailOpenBlocked")}: ${msg(blockedReason)}`
              : msg("detailOpenSource")
          }
          onClick={() => void run(() => openOriginalTab(asset, source))}
        >
          {unsafe ? (
            <Lock size={13} aria-hidden="true" />
          ) : (
            <ExternalLink size={13} aria-hidden="true" />
          )}
        </Button>
        {imageActions && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              disabled={busy}
              aria-label={msg("detailGoogleImages")}
              title={msg("detailGoogleImages")}
              onClick={() => void run(() => openLensTab(source))}
            >
              <Search size={13} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              disabled={busy || !readable}
              aria-label={msg("quickCopyImage")}
              title={msg("quickCopyImage")}
              onClick={copy}
            >
              <Copy size={13} aria-hidden="true" />
            </Button>
          </>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          disabled={busy || (!readable && !canDownloadOriginal(asset))}
          aria-label={msg("downloadAsset")}
          title={msg("downloadAsset")}
          onClick={download}
        >
          {busy ? (
            <LoaderCircle
              size={13}
              className="animate-spin"
              aria-hidden="true"
            />
          ) : (
            <Download size={13} aria-hidden="true" />
          )}
        </Button>
      </div>
      {status && (
        <span role="status" className="text-[10px] text-muted">
          {msg(status)}
        </span>
      )}
    </>
  );
}
