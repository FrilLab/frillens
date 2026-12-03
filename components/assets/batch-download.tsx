import { Download, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  chooseArchiveDestination,
  saveArchiveToFile,
} from "../../lib/assets/archive-export";
import { assetTrust } from "../../lib/assets/asset-trust";
import {
  type BatchFailure,
  batchSelection,
  exportReviewedBatch,
  type ReviewedAsset,
  reviewBatch,
} from "../../lib/assets/batch";
import { prepareAssetExport } from "../../lib/assets/export";
import { FileDestinationError } from "../../lib/assets/file-destination";
import { isMediaCategory } from "../../lib/assets/media";
import { selectedAssetBytes } from "../../lib/assets/metadata";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  PREVIEW_BACKGROUNDS,
  type PreviewBackground,
} from "../../lib/assets/preview-background";
import type { SvgPipelineResult } from "../../lib/assets/svg/types";
import {
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  MAX_FILE_ARCHIVE_BYTES,
} from "../../lib/assets/zip";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import type { ArchivePart } from "../../lib/workers/protocol";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";
import { statusMessageKey } from "./asset-thumbnail";
import { DownloadWarning } from "./download-warning";

interface Props {
  selected: Asset[];
  visible: Asset[];
  onSelect: (ids: number[]) => void;
  handedOff: ReadonlySet<number>;
  onHandedOff: (ids: number[]) => void;
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>;
  canDownloadOriginal?: (asset: Asset) => boolean;
  downloadOriginal?: (asset: Asset) => Promise<number>;
  fileDestination?: boolean;
  canStreamArchive?: (asset: Asset) => boolean;
  archiveMediaParts?: (
    asset: Asset,
    signal: AbortSignal,
  ) => AsyncIterable<ArchivePart>;
  previewBackground: PreviewBackground;
  onPreviewBackgroundChange: (color: PreviewBackground) => void;
}

const msg = (key: string, values?: string[]) =>
  chrome.i18n.getMessage(key, values);

export function BatchDownload({
  selected,
  visible,
  onSelect,
  handedOff,
  onHandedOff,
  read,
  inspectSvg,
  canDownloadOriginal,
  downloadOriginal,
  fileDestination,
  canStreamArchive,
  archiveMediaParts,
  previewBackground,
  onPreviewBackgroundChange,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<ReviewedAsset[] | null>(null);
  const [status, setStatus] = useState("");
  const [failures, setFailures] = useState<BatchFailure[]>([]);
  const revision = useRef(0);
  const operation = useRef<AbortController | null>(null);
  const runAccepted = useRef(new Set<number>());
  const urlsRef = useRef(new ObjectUrlRegistry());
  const selectionKey = selected
    .map((asset) => asset.id)
    .sort((a, b) => a - b)
    .join(",");
  const internalSelection = useRef<string | null>(null);
  const checkbox = useRef<HTMLInputElement | null>(null);
  const { ids, all, partial } = batchSelection(
    visible
      .filter((asset) => !handedOff.has(asset.id))
      .map((asset) => asset.id),
    selected.map((asset) => asset.id),
  );
  const hiddenCount = selected.filter(
    (asset) => !visible.some((item) => item.id === asset.id),
  ).length;

  const capacity = Math.max(visible.length, selected.length);
  const selectionLabel = msg("batchSelected", [
    `${selected.length}/${capacity}`,
  ]);

  const skipped = new Map<string, { failure: BatchFailure; count: number }>();
  for (const failure of failures) {
    const key = JSON.stringify([failure.name, failure.reason]);
    const previous = skipped.get(key);
    skipped.set(key, { failure, count: (previous?.count ?? 0) + 1 });
  }

  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = partial;
  }, [partial]);

  useEffect(() => {
    if (internalSelection.current === selectionKey) {
      internalSelection.current = null;
      return;
    }
    internalSelection.current = null;
    revision.current += 1;
    operation.current?.abort();
    operation.current = null;
    runAccepted.current.clear();
    setReview(null);
    setBusy(false);
    setStatus("");
    setFailures([]);
  }, [selectionKey]);

  useEffect(() => {
    const urls = urlsRef.current;
    return () => {
      revision.current += 1;
      operation.current?.abort();
      urls.dispose();
    };
  }, []);

  function cancel() {
    revision.current += 1;
    operation.current?.abort();
    operation.current = null;
    if (runAccepted.current.size) {
      applySelection(
        selected
          .map((asset) => asset.id)
          .filter((id) => !runAccepted.current.has(id)),
      );
    }
    runAccepted.current.clear();
    setReview(null);
    setBusy(false);
    setStatus("");
    setFailures([]);
  }

  function applySelection(ids: number[]) {
    const nextKey = [...ids].sort((a, b) => a - b).join(",");
    if (nextKey === selectionKey) return;
    internalSelection.current = nextKey;
    onSelect(ids);
  }

  async function saveReview(
    items: ReviewedAsset[],
    verifiedOnly: boolean,
    current: number,
    destination?: FileSystemFileHandle | null,
  ) {
    const signal = operation.current?.signal;
    if (!signal || signal.aborted) return;
    setReview(null);
    setBusy(true);
    const chosen = items.filter(
      (item) => !verifiedOnly || item.trust === "verified",
    );
    if (verifiedOnly) applySelection(chosen.map((item) => item.asset.id));
    setStatus(msg("batchExportProgress", ["0", String(chosen.length)]));
    try {
      const result = await exportReviewedBatch({
        reviewed: items,
        verifiedOnly,
        read,
        active: () => current === revision.current,
        inspectSvg,
        canDownloadOriginal,
        downloadOriginal: downloadOriginal
          ? async (asset) => {
              const id = await downloadOriginal(asset);
              await waitForDownloadCompletion(
                id,
                signal,
                isMediaCategory(asset.category) ? 30 * 60_000 : undefined,
              );
              return id;
            }
          : undefined,
        signal,
        saveStream: destination
          ? (entries) => saveArchiveToFile(entries, destination, signal)
          : undefined,
        savePart: async (zip, part) => {
          if (signal.aborted) throw new Error("cancelled");
          const url = urlsRef.current.create(zip);
          try {
            const id = await chrome.downloads.download({
              url,
              filename:
                part === 1
                  ? "frillens-assets.zip"
                  : `frillens-assets-${part}.zip`,
              conflictAction: "uniquify",
            });
            await waitForDownloadCompletion(id, signal);
          } finally {
            urlsRef.current.revoke(url);
          }
        },
        onAccepted: (ids) => {
          for (const id of ids) runAccepted.current.add(id);
          onHandedOff(ids);
        },
        progress: (done, total) =>
          setStatus(msg("batchExportProgress", [String(done), String(total)])),
      });
      if (!result || current !== revision.current) return;
      setFailures(result.failures);
      applySelection(
        chosen
          .map((item) => item.asset.id)
          .filter((id) => !result.accepted.includes(id)),
      );
      setStatus(
        msg("batchExportResult", [
          String(result.parts),
          String(result.accepted.length),
          String(result.failures.length),
        ]),
      );
    } catch (error) {
      if (current === revision.current)
        setStatus(
          msg(
            error instanceof FileDestinationError
              ? "mediaFileDestinationWriteFailed"
              : "batchDownloadFailed",
          ),
        );
    } finally {
      if (current === revision.current) {
        operation.current = null;
        runAccepted.current.clear();
        setBusy(false);
      }
    }
  }

  async function download() {
    if (busy || review || !selected.length) return;
    const current = ++revision.current;
    operation.current?.abort();
    operation.current = new AbortController();
    runAccepted.current.clear();
    setBusy(true);
    setStatus(msg("batchVerifyProgress", ["0", String(selected.length)]));
    setFailures([]);
    try {
      const signal = operation.current.signal;
      if (
        fileDestination &&
        archiveMediaParts &&
        selected.some((asset) => canStreamArchive?.(asset))
      ) {
        const destination = await chooseArchiveDestination();
        if (current !== revision.current || signal.aborted) return;
        if (!destination) {
          setStatus(msg("mediaFileDestinationUnavailable"));
          return;
        }
        async function* entries(): AsyncIterable<ArchivePart> {
          for (const [index, asset] of selected.entries()) {
            signal.throwIfAborted();
            setStatus(
              msg("batchExportProgress", [
                String(index + 1),
                String(selected.length),
              ]),
            );
            if (archiveMediaParts && canStreamArchive?.(asset))
              yield* archiveMediaParts(asset, signal);
            else {
              const prepared = await prepareAssetExport(
                asset,
                read,
                inspectSvg,
              );
              yield { name: prepared.filename, blob: prepared.blob };
            }
          }
        }
        await saveArchiveToFile(entries(), destination, signal);
        if (current !== revision.current || signal.aborted) return;
        onHandedOff(selected.map((asset) => asset.id));
        applySelection([]);
        setStatus(
          msg("batchExportResult", ["1", String(selected.length), "0"]),
        );
        return;
      }
      // Keep the native picker inside the initiating gesture.

      const usePicker =
        fileDestination &&
        selected.length <= MAX_BATCH_FILES &&
        selected.every(
          (asset) => assetTrust(asset) === "verified" && asset.size !== null,
        ) &&
        selected.reduce((sum, asset) => sum + (asset.size ?? 0), 0) <=
          MAX_FILE_ARCHIVE_BYTES;
      const destination = usePicker ? await chooseArchiveDestination() : null;
      if (current !== revision.current) return;
      const items = await reviewBatch(
        selected,
        read,
        () => current === revision.current,
        inspectSvg,
        canDownloadOriginal,
        undefined,
        (done, total) =>
          setStatus(msg("batchVerifyProgress", [String(done), String(total)])),
        destination ? MAX_FILE_ARCHIVE_BYTES : MAX_BATCH_BYTES,
      );
      if (!items || current !== revision.current) return;
      if (items.some((item) => item.trust !== "verified")) {
        setReview(items);
      } else {
        await saveReview(items, false, current, destination);
      }
    } catch (error) {
      if (current === revision.current) {
        setStatus(
          error instanceof DOMException && error.name === "AbortError"
            ? ""
            : msg(
                error instanceof FileDestinationError
                  ? "mediaFileDestinationWriteFailed"
                  : "batchDownloadFailed",
              ),
        );
      }
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }

  return (
    <div className="space-y-1 border-b border-border pb-2">
      {review && (
        <DownloadWarning
          items={review}
          onCancel={cancel}
          onConfirm={(only) => void saveReview(review, only, revision.current)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <label
          className="mr-auto flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted"
          title={msg("batchLimit")}
        >
          <input
            ref={checkbox}
            type="checkbox"
            className="accent-[#1186ce]"
            aria-label={msg("selectVisible")}
            checked={all}
            disabled={busy || (ids.length === 0 && selected.length === 0)}
            onChange={(event) => {
              cancel();
              onSelect(event.target.checked ? ids : []);
            }}
          />
          {selectionLabel}
          {selected.length > 0 && ` · ${selectedAssetBytes(selected)}`}
          {hiddenCount > 0
            ? ` (${msg("batchHidden", [String(hiddenCount)])})`
            : ""}
        </label>
        {busy && (
          <Button type="button" size="sm" variant="ghost" onClick={cancel}>
            {msg("cancelBatch")}
          </Button>
        )}
        <fieldset
          aria-label={msg("previewBackground")}
          className="flex min-w-0 shrink-0 items-center gap-1"
        >
          {PREVIEW_BACKGROUNDS.map(({ value, label }) => (
            <Button
              key={value}
              type="button"
              variant="ghost"
              size="icon"
              aria-label={msg(label)}
              aria-pressed={previewBackground === value}
              data-preview-background={value}
              className="asset-preview-background size-5 shrink-0 rounded-sm border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-ring"
              onClick={() => onPreviewBackgroundChange(value)}
            />
          ))}
        </fieldset>
        <Button
          type="button"
          size="sm"
          disabled={busy || Boolean(review) || selected.length === 0}
          onClick={() => void download()}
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
          {msg("downloadAsset")}
        </Button>
      </div>
      {failures.length > 0 && (
        <details className="text-xs text-muted">
          <summary>{msg("batchSkippedFiles")}</summary>
          <ul>
            {[...skipped].map(([key, { failure, count }]) => (
              <li key={key} className="break-all">
                {failure.name}
                {count > 1 ? ` (×${count})` : ""} ·{" "}
                {msg(
                  statusMessageKey(
                    failure.status ??
                      (failure.reason === "signature_mismatch"
                        ? "invalid_svg"
                        : "source_unavailable"),
                  ),
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(status || busy) && (
        <p role="status" className="text-xs text-muted">
          {status || msg("batchPreparing")}
        </p>
      )}
    </div>
  );
}
