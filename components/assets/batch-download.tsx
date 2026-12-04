import { Download, LoaderCircle } from "lucide-react";
import {
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  chooseArchiveDestination,
  saveArchiveToFile,
} from "../../lib/assets/archive-export";
import {
  assetAllowedInMode,
  type BatchFailure,
  batchSelection,
  exportReviewedBatch,
  type ReviewedAsset,
  reviewBatch,
} from "../../lib/assets/batch";
import { prepareAssetExport } from "../../lib/assets/export";
import {
  FileDestinationError,
  fileDestinationMessage,
  supportsFileDestination,
} from "../../lib/assets/file-destination";
import { isMediaCategory } from "../../lib/assets/media";
import {
  displayAssetSize,
  selectedAssetBytes,
} from "../../lib/assets/metadata";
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
import type { QuickOperationRequest } from "../../lib/runtime/quick-operation";
import type { ArchivePart } from "../../lib/workers/protocol";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";
import { statusMessageKey } from "./asset-thumbnail";
import { DownloadWarning } from "./download-warning";

interface Props {
  compact?: boolean;
  blocked?: boolean;
  requestRef?: Ref<() => void>;
  onActivityChange?: (active: boolean) => void;
  selected: Asset[];
  sequenceArchive?: string;
  preferencesOnly?: boolean;
  visible: Asset[];
  safeMode: boolean;
  onSafeModeChange: (safe: boolean) => void;
  onSelect: (ids: number[]) => void;
  handedOff: ReadonlySet<number>;
  onHandedOff: (ids: number[]) => void;
  read: (asset: Asset, signal?: AbortSignal) => Promise<Blob>;
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>;
  canDownloadOriginal?: (asset: Asset) => boolean;
  downloadOriginal?: (asset: Asset) => Promise<number>;
  onRoute?: (
    request: QuickOperationRequest,
    proceed: () => void,
    contextFailure?: boolean,
  ) => boolean;
  filePreferred?: boolean;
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
  compact = false,
  blocked = false,
  requestRef,
  onActivityChange,
  selected,
  sequenceArchive,
  preferencesOnly = false,
  visible,
  safeMode,
  onSafeModeChange,
  onSelect,
  handedOff,
  onHandedOff,
  read,
  inspectSvg,
  canDownloadOriginal,
  downloadOriginal,
  onRoute,
  filePreferred,
  canStreamArchive,
  archiveMediaParts,
  previewBackground,
  onPreviewBackgroundChange,
}: Props) {
  const zipName = sequenceArchive ?? "frillens-assets.zip";
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<ReviewedAsset[] | null>(null);
  const [status, setStatus] = useState("");
  const [partsAlternative, setPartsAlternative] = useState(false);
  const [reviewDestination, setReviewDestination] =
    useState<FileSystemFileHandle | null>(null);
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

  const capacity = visible.length;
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

  const lastSafeMode = useRef(safeMode);
  useLayoutEffect(() => {
    const safeModeChanged = lastSafeMode.current !== safeMode;
    lastSafeMode.current = safeMode;
    if (!safeModeChanged && internalSelection.current === selectionKey) {
      internalSelection.current = null;
      return;
    }
    internalSelection.current = null;
    revision.current += 1;
    operation.current?.abort();
    operation.current = null;
    runAccepted.current.clear();
    setReview(null);
    setReviewDestination(null);
    setPartsAlternative(false);
    setBusy(false);
    setStatus("");
    setFailures([]);
  }, [selectionKey, safeMode]);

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
    setReviewDestination(null);
    setPartsAlternative(false);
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
    setReviewDestination(null);
    const chosen = items.filter(
      (item) =>
        (!verifiedOnly || item.trust === "verified") &&
        (!safeMode || item.trust !== "unsafe"),
    );
    if (verifiedOnly || safeMode)
      applySelection(chosen.map((item) => item.asset.id));
    setStatus(msg("batchExportProgress", ["0", String(chosen.length)]));
    try {
      const result = await exportReviewedBatch({
        reviewed: items,
        verifiedOnly,
        safeMode,
        read: (asset) => read(asset, signal),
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
                false,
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
                part === 1 ? zipName : `${zipName.slice(0, -4)}-${part}.zip`,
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
              ? fileDestinationMessage(error)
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

  function requestDownload() {
    if (blocked || busy || review || !selected.length) return;
    const knownBytes = selected.reduce(
      (sum, asset) => sum + (displayAssetSize(asset) ?? 0),
      0,
    );
    const streamed = Boolean(
      archiveMediaParts && selected.some((asset) => canStreamArchive?.(asset)),
    );
    const useFile = Boolean(
      selected.length <= MAX_BATCH_FILES &&
        (streamed ||
          ((filePreferred || knownBytes > MAX_BATCH_BYTES) &&
            supportsFileDestination() &&
            selected.every((asset) => displayAssetSize(asset) !== null) &&
            knownBytes <= MAX_FILE_ARCHIVE_BYTES)),
    );
    const request: QuickOperationRequest = {
      operation: "archive",
      assetIds: selected.map((asset) => asset.id),
      knownBytes,
      needsFile: useFile,
    };
    const proceed = () => void download(request, streamed);
    if (onRoute?.(request, proceed)) {
      if (request.needsFile) setPartsAlternative(true);
    } else proceed();
  }

  async function download(request: QuickOperationRequest, streamed: boolean) {
    if (busy || review || !selected.length) return;
    const current = ++revision.current;
    operation.current?.abort();
    operation.current = new AbortController();
    runAccepted.current.clear();
    setBusy(true);
    setPartsAlternative(false);
    setStatus(msg("batchVerifyProgress", ["0", String(selected.length)]));
    setFailures([]);
    let processingName = "";
    try {
      const signal = operation.current.signal;
      const destination = request.needsFile
        ? await chooseArchiveDestination(zipName)
        : null;
      if (current !== revision.current || signal.aborted) return;
      if (request.needsFile && !destination)
        throw new FileDestinationError("context", null);
      if (streamed && destination) {
        async function* entries(): AsyncIterable<ArchivePart> {
          for (const [index, asset] of selected.entries()) {
            signal.throwIfAborted();
            if (!assetAllowedInMode(asset, safeMode))
              throw new Error("unsafe_asset");
            processingName = asset.name;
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
                (item) => read(item, signal),
                inspectSvg,
              );
              signal.throwIfAborted();
              if (safeMode && prepared.mode === "sanitized")
                throw new Error("unsafe_asset");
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
      const items = await reviewBatch(
        selected,
        (asset) => read(asset, signal),
        () => current === revision.current,
        inspectSvg,
        canDownloadOriginal,
        undefined,
        (done, total) =>
          setStatus(msg("batchVerifyProgress", [String(done), String(total)])),
        destination ? MAX_FILE_ARCHIVE_BYTES : MAX_BATCH_BYTES,
      );
      if (!items || current !== revision.current) return;
      const allowed = safeMode
        ? items.filter((item) => item.trust !== "unsafe")
        : items;
      if (allowed.length !== items.length)
        applySelection(allowed.map((item) => item.asset.id));
      if (!allowed.length) {
        setStatus(msg("batchDownloadFailed"));
        return;
      }
      if (allowed.some((item) => item.trust !== "verified")) {
        setReviewDestination(destination);
        setReview(allowed);
      } else {
        await saveReview(allowed, false, current, destination);
      }
    } catch (error) {
      if (current === revision.current) {
        if (error instanceof DOMException && error.name === "AbortError") {
          setStatus(msg("fileDestinationCancelled"));
          return;
        }
        if (request.needsFile) setPartsAlternative(true);
        if (
          error instanceof FileDestinationError &&
          error.stage === "context"
        ) {
          onRoute?.(request, () => {}, true);
        }
        setStatus(
          error instanceof FileDestinationError
            ? msg(fileDestinationMessage(error))
            : processingName
              ? msg("batchArchiveEntryFailed", [processingName])
              : msg("batchDownloadFailed"),
        );
      }
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }

  useImperativeHandle(requestRef, () => requestDownload);

  useEffect(() => {
    onActivityChange?.(busy || Boolean(review));
  }, [busy, review, onActivityChange]);

  useEffect(() => () => onActivityChange?.(false), [onActivityChange]);

  return (
    <div className="space-y-1 border-b border-border pb-2">
      {review && (
        <DownloadWarning
          items={review}
          fileDestination={Boolean(reviewDestination)}
          onCancel={cancel}
          onConfirm={(only) =>
            void saveReview(
              review,
              only,
              revision.current,
              only ? reviewDestination : null,
            )
          }
        />
      )}
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {!preferencesOnly && !sequenceArchive && (
            <label
              className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted"
              title={msg("batchLimit")}
            >
              <input
                ref={checkbox}
                type="checkbox"
                className="accent-[#1186ce]"
                aria-label={msg("selectVisible")}
                checked={all}
                disabled={
                  blocked || busy || (ids.length === 0 && selected.length === 0)
                }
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
          )}
          {!compact && !sequenceArchive && (
            <Button
              type="button"
              size="sm"
              variant="filter"
              className="h-6"
              aria-pressed={safeMode}
              tooltip={msg("safeModeHelp")}
              disabled={busy || Boolean(review)}
              onClick={() => {
                cancel();
                onSafeModeChange(!safeMode);
              }}
            >
              {msg("safeMode")}
            </Button>
          )}
          {busy && (
            <Button type="button" size="sm" variant="ghost" onClick={cancel}>
              {msg("cancelBatch")}
            </Button>
          )}
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          {!compact && !sequenceArchive && (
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
          )}
          {!preferencesOnly && (
            <Button
              type="button"
              size="sm"
              disabled={
                blocked || busy || Boolean(review) || selected.length === 0
              }
              onClick={requestDownload}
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
              {msg(sequenceArchive ? "sequenceDownloadZip" : "downloadZip")}
            </Button>
          )}
        </div>
      </div>
      {partsAlternative && !busy && !review && (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void download(
              {
                operation: "archive",
                assetIds: [],
                knownBytes: 0,
                needsFile: false,
              },
              false,
            )
          }
        >
          {msg("archivePartsAlternative")}
        </Button>
      )}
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
