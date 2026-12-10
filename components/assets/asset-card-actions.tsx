import {
  Copy,
  Download,
  ExternalLink,
  LoaderCircle,
  Search,
} from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { prepareAssetExport } from "../../lib/assets/export";
import { extendedFormat } from "../../lib/assets/extended-formats";
import { isMediaCategory } from "../../lib/assets/media";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  allowQuickNativeFallback,
  copyAssetImage,
  openLensTab,
  openOriginalTab,
  originalTabBlockReason,
  supportsImageActions,
} from "../../lib/assets/quick-actions";
import { canReadAsset } from "../../lib/assets/resource";
import type { SvgPipelineResult } from "../../lib/assets/svg/types";
import type { OperationClient } from "../../lib/runtime/operation-client";
import { assetOperationKind } from "../../lib/runtime/operation-progress";
import type { QuickSurface } from "../../lib/runtime/quick-operation";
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
  onBusyChange,
  lock,
  operationClient,
  surface,
  tabId,
}: {
  asset: Asset;
  source: string | null;
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  onDownloaded: (id: number) => void;
  onBusyChange?: (busy: boolean) => void;
  lock: RefObject<AbortController | null>;
  operationClient?: OperationClient | undefined;
  surface?: QuickSurface | undefined;
  tabId?: number | undefined;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const own = useRef<AbortController | null>(null);

  useEffect(() => () => own.current?.abort(), []);

  const imageActions = supportsImageActions(asset);
  const media = isMediaCategory(asset.category);
  const font = asset.category === "font";
  if (!imageActions && !media && !font && !extendedFormat(asset.format))
    return null;
  const readable = canReadAsset(asset);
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
    onBusyChange?.(true);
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
      onBusyChange?.(false);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function copy() {
    void run(
      (signal) => copyAssetImage(asset, read, inspectSvg, signal),
      "quickImageCopied",
    );
  }

  function download() {
    void run(async (signal) => {
      const op = operationClient?.start({
        name: asset.name,
        kind: assetOperationKind(asset),
        stage: "acquiring",
        tabId,
        surface,
        ...(asset.size && asset.size > 0 ? { totalBytes: asset.size } : {}),
        cancellable: true,
        signal,
        onCancel: () => own.current?.abort(),
      });
      let prepared: Awaited<ReturnType<typeof prepareAssetExport>>;
      try {
        prepared = await prepareAssetExport(asset, read, inspectSvg);
      } catch (error) {
        signal.throwIfAborted();
        if (
          !allowQuickNativeFallback(asset, error) ||
          !canDownloadOriginal(asset)
        ) {
          if (op) operationClient?.fail(op.id, "detailActionFailed");
          throw error;
        }
        if (
          !window.confirm(
            msg(media ? "trustMediaNativeConfirm" : "trustNativeConfirm"),
          )
        ) {
          if (op) void operationClient?.cancel(op.id);
          return;
        }
        if (op) operationClient?.update(op.id, { stage: "downloading" }, true);
        const id = await downloadOriginal(asset);
        if (op) void operationClient?.attachBrowserDownload(op.id, id);
        try {
          await waitForDownloadCompletion(
            id,
            signal,
            media ? 30 * 60_000 : undefined,
            false,
          );
          if (op && !signal.aborted) operationClient?.complete(op.id);
          if (!signal.aborted) onDownloaded(asset.id);
        } catch (dlErr) {
          if (op && !signal.aborted) {
            operationClient?.fail(op.id, "originalDownloadInterrupted");
          }
          throw dlErr;
        }
        return;
      }
      signal.throwIfAborted();
      if (
        prepared.mode === "sanitized" &&
        !window.confirm(msg("quickSanitizedConfirm"))
      ) {
        if (op) void operationClient?.cancel(op.id);
        return;
      }
      if (op) {
        operationClient?.update(
          op.id,
          {
            name: prepared.filename,
            stage: "saving",
            completedBytes: 0,
            totalBytes: prepared.blob.size,
          },
          true,
        );
      }
      const url = URL.createObjectURL(prepared.blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename: prepared.filename,
          conflictAction: "uniquify",
        });
        if (op) void operationClient?.attachBrowserDownload(op.id, id);
        await waitForDownloadCompletion(id, signal);
        if (op && !signal.aborted) {
          operationClient?.complete(op.id, {
            completedBytes: prepared.blob.size,
            totalBytes: prepared.blob.size,
          });
        }
        if (!signal.aborted) onDownloaded(asset.id);
      } catch (dlErr) {
        if (op && !signal.aborted) {
          operationClient?.fail(op.id, "detailActionFailed");
        }
        throw dlErr;
      } finally {
        URL.revokeObjectURL(url);
      }
    });
  }

  return (
    <>
      <div className="absolute top-2 right-2 z-10 flex items-center gap-0.5 rounded-sm border border-border bg-background/95 p-0.5 shadow-sm">
        {!font && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            disabled={busy || Boolean(blockedReason)}
            aria-label={
              blockedReason ? msg("detailOpenBlocked") : msg("detailOpenSource")
            }
            tooltip={
              blockedReason ? msg("detailBlocked") : msg("detailOpenSource")
            }
            dangerTooltip={Boolean(blockedReason)}
            onClick={() => void run(() => openOriginalTab(asset, source))}
          >
            <ExternalLink size={13} aria-hidden="true" />
          </Button>
        )}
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
