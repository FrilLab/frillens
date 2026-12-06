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
import type { OperationClient } from "../../lib/runtime/operation-client";
import type {
  QuickOperationRequest,
  QuickSurface,
} from "../../lib/runtime/quick-operation";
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
  operationClient?: OperationClient | undefined;
  surface?: QuickSurface | undefined;
  tabId?: number | undefined;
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
  operationClient,
  surface,
  tabId,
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
  const activeOpId = useRef<string | null>(null);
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
    if (activeOpId.current) {
      void operationClient?.cancel(activeOpId.current);
      activeOpId.current = null;
    }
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
    const opId = activeOpId.current;
    if (opId) {
      operationClient?.update(
        opId,
        {
          stage: "compressing",
          completedUnits: 0,
          totalUnits: chosen.length,
          unit: sequenceArchive ? "frames" : "files",
        },
        true,
      );
    }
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
          ? (entries) =>
              saveArchiveToFile(entries, destination, signal, (done, total) => {
                if (opId) {
                  operationClient?.update(opId, {
                    stage: "saving",
                    completedBytes: done,
                    ...(total > 0 ? { totalBytes: total } : {}),
                  });
                }
              })
          : undefined,
        savePart: async (zip, part) => {
          if (signal.aborted) throw new Error("cancelled");
          if (opId) {
            operationClient?.update(
              opId,
              {
                stage: "saving",
                completedBytes: 0,
                totalBytes: zip.size,
              },
              true,
            );
          }
          const url = urlsRef.current.create(zip);
          try {
            const id = await chrome.downloads.download({
              url,
              filename:
                part === 1 ? zipName : `${zipName.slice(0, -4)}-${part}.zip`,
              conflictAction: "uniquify",
            });
            if (opId) {
              void operationClient?.attachBrowserDownload(opId, id);
            }
            await waitForDownloadCompletion(id, signal);
          } finally {
            urlsRef.current.revoke(url);
          }
        },
        onAccepted: (ids) => {
          for (const id of ids) runAccepted.current.add(id);
          onHandedOff(ids);
        },
        onStage: (stage) => {
          if (opId) operationClient?.update(opId, { stage }, true);
        },
        onArchiveBytes: (done, total) => {
          if (opId) {
            operationClient?.update(opId, {
              completedBytes: done,
              ...(total > 0 ? { totalBytes: total } : {}),
            });
          }
        },
        progress: (done, total) => {
          setStatus(msg("batchExportProgress", [String(done), String(total)]));
          if (opId) {
            operationClient?.update(opId, {
              completedUnits: done,
              totalUnits: total,
              unit: sequenceArchive ? "frames" : "files",
            });
          }
        },
      });
      if (!result || current !== revision.current) return;
      if (opId) {
        if (result.accepted.length > 0) {
          operationClient?.complete(opId, {
            completedUnits: result.accepted.length,
            totalUnits: chosen.length,
          });
        } else {
          operationClient?.fail(opId, "batchDownloadFailed");
        }
        activeOpId.current = null;
      }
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
      if (current === revision.current) {
        const messageKey =
          error instanceof FileDestinationError
            ? fileDestinationMessage(error)
            : "batchDownloadFailed";
        if (opId) {
          operationClient?.fail(opId, messageKey);
          activeOpId.current = null;
        }
        setStatus(msg(messageKey));
      }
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
      fileCount: selected.length,
      requiresCompression: true,
      needsFile: useFile,
      exportConfig: {
        safeMode,
        filename: zipName,
      },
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
    const controller = new AbortController();
    operation.current = controller;
    runAccepted.current.clear();
    setBusy(true);
    setPartsAlternative(false);
    setStatus(msg("batchVerifyProgress", ["0", String(selected.length)]));
    setFailures([]);
    const op = operationClient?.start({
      name: zipName,
      kind: sequenceArchive ? "sequence-export" : "zip-export",
      stage: "validating",
      tabId,
      surface,
      ...(request.knownBytes > 0 ? { totalBytes: request.knownBytes } : {}),
      totalUnits: selected.length,
      unit: sequenceArchive ? "frames" : "files",
      cancellable: true,
      signal: controller.signal,
      onCancel: () => cancel(),
    });
    activeOpId.current = op?.id ?? null;
    let processingName = "";
    try {
      const signal = controller.signal;
      const destination = request.needsFile
        ? await chooseArchiveDestination(zipName)
        : null;
      if (current !== revision.current || signal.aborted) return;
      if (request.needsFile && !destination)
        throw new FileDestinationError("context", null);
      if (streamed && destination) {
        if (op) {
          operationClient?.update(op.id, { stage: "compressing" }, true);
        }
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
            if (op) {
              operationClient?.update(op.id, {
                completedUnits: index + 1,
                totalUnits: selected.length,
              });
            }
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
        await saveArchiveToFile(
          entries(),
          destination,
          signal,
          (done, total) => {
            if (op) {
              operationClient?.update(op.id, {
                stage: "saving",
                completedBytes: done,
                ...(total > 0 ? { totalBytes: total } : {}),
              });
            }
          },
        );
        if (current !== revision.current || signal.aborted) return;
        if (op) {
          operationClient?.complete(op.id, {
            completedUnits: selected.length,
            totalUnits: selected.length,
          });
          activeOpId.current = null;
        }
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
        (done, total) => {
          setStatus(msg("batchVerifyProgress", [String(done), String(total)]));
          if (op) {
            operationClient?.update(op.id, {
              stage: "validating",
              completedUnits: done,
              totalUnits: total,
            });
          }
        },
        destination ? MAX_FILE_ARCHIVE_BYTES : MAX_BATCH_BYTES,
      );
      if (!items || current !== revision.current) return;
      const allowed = safeMode
        ? items.filter((item) => item.trust !== "unsafe")
        : items;
      if (allowed.length !== items.length)
        applySelection(allowed.map((item) => item.asset.id));
      if (!allowed.length) {
        if (op) {
          operationClient?.fail(op.id, "batchDownloadFailed");
          activeOpId.current = null;
        }
        setStatus(msg("batchDownloadFailed"));
        return;
      }
      if (allowed.some((item) => item.trust !== "verified")) {
        if (op) {
          operationClient?.update(op.id, { stage: "preparing" }, true);
        }
        setReviewDestination(destination);
        setReview(allowed);
      } else {
        await saveReview(allowed, false, current, destination);
      }
    } catch (error) {
      if (current === revision.current) {
        if (error instanceof DOMException && error.name === "AbortError") {
          if (op) {
            void operationClient?.cancel(op.id);
            activeOpId.current = null;
          }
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
        const errKey =
          error instanceof FileDestinationError
            ? fileDestinationMessage(error)
            : "batchDownloadFailed";
        if (op) {
          operationClient?.fail(op.id, errKey);
          activeOpId.current = null;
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
