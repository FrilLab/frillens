import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  encodeRasterExport,
  type RasterExportFormat,
  type RasterExportHandle,
  type RasterExportPhase,
  type RasterExportSlot,
  type RasterSize,
  rasterExportFilename,
  rasterExportFormats,
  rasterExportSize,
} from "../../lib/rendering/raster-export";
import type { OperationClient } from "../../lib/runtime/operation-client";
import type { QuickSurface } from "../../lib/runtime/quick-operation";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const msg = (key: string) => chrome.i18n.getMessage(key);

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      !el.closest("fieldset[disabled]") &&
      el.getAttribute("aria-hidden") !== "true",
  );
}

function restoreFocus(trigger: HTMLElement | null) {
  if (
    trigger?.isConnected &&
    !(trigger as HTMLButtonElement).disabled &&
    !trigger.closest("fieldset[disabled]")
  ) {
    trigger.focus();
    return;
  }
  const container =
    trigger?.closest<HTMLElement>("section, aside, main") ??
    document.querySelector<HTMLElement>("main") ??
    document.body;
  const fallback = getFocusableElements(container).find(
    (el) => !el.closest("dialog"),
  );
  fallback?.focus();
}

export function RasterExport({
  source,
  original,
  name,
  busy,
  slot,
  phase,
  beforeEncode,
  confirmCurrent,
  operationClient,
  surface,
  tabId,
}: {
  source: Blob;
  original: RasterSize;
  name: string;
  busy: boolean;
  slot: RasterExportSlot;
  phase: RasterExportPhase;
  beforeEncode?: (() => Promise<void>) | undefined;
  confirmCurrent(signal: AbortSignal): Promise<void>;
  operationClient?: OperationClient | undefined;
  surface?: QuickSurface | undefined;
  tabId?: number | undefined;
}) {
  const region = useId();
  const titleId = `${region}-title`;
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<RasterExportFormat>("png");
  const [width, setWidth] = useState(String(original.width));
  const [height, setHeight] = useState(String(original.height));
  const [locked, setLocked] = useState(true);
  const [quality, setQuality] = useState(90);
  const [status, setStatus] = useState("");
  const previousFocus = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formatRef = useRef<HTMLSelectElement>(null);
  const operation = useRef<RasterExportHandle | null>(null);
  const mounted = useRef(true);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Logical cancellation only: keep the view-owned slot occupied until the
      // underlying native decode/encode promise settles and releases resources.
      operation.current?.cancel();
      operation.current = null;
    };
  }, []);

  const closeDialog = useCallback(() => {
    if (operation.current) {
      operation.current.cancel();
      operation.current = null;
    }
    setOpen(false);
    setStatus("");
    const target = previousFocus.current;
    queueMicrotask(() => {
      if (mounted.current) restoreFocus(target);
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const element = dialogRef.current;
    if (!element) return;
    if (typeof element.showModal === "function") {
      if (!element.open) element.showModal();
    } else {
      element.setAttribute("open", "");
    }
    const focusTarget = formatRef.current ?? getFocusableElements(element)[0];
    focusTarget?.focus();
    return () => {
      if (typeof element.close === "function") {
        if (element.open) element.close();
      } else {
        element.removeAttribute("open");
      }
    };
  }, [open]);

  const output = { width: Number(width), height: Number(height) };
  const valid = rasterExportSize(original, output);
  const filename = valid ? rasterExportFilename(name, format, output) : "";

  async function save() {
    if (!valid || busy || slot.busy || operation.current) return;
    const handle = slot.acquire();
    if (!handle) return;
    operation.current = handle;
    setStatus("rasterExportProcessing");
    const op = operationClient?.start({
      name: filename,
      kind: "raster-export",
      stage: "preparing",
      tabId,
      surface,
      cancellable: true,
      signal: handle.signal,
      onCancel: () => handle.cancel(),
    });
    try {
      await beforeEncode?.();
      handle.signal.throwIfAborted();
      if (op) operationClient?.update(op.id, { stage: "processing" }, true);
      const blob = await encodeRasterExport(
        source,
        original,
        output,
        format,
        quality / 100,
        handle.signal,
      );
      await confirmCurrent(handle.signal);
      handle.signal.throwIfAborted();
      if (op) {
        operationClient?.update(
          op.id,
          { stage: "saving", completedBytes: 0, totalBytes: blob.size },
          true,
        );
      }
      const url = URL.createObjectURL(blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename,
          conflictAction: "uniquify",
        });
        if (op) void operationClient?.attachBrowserDownload(op.id, id);
        await waitForDownloadCompletion(id, handle.signal);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (op && !handle.signal.aborted) {
        operationClient?.complete(op.id, {
          completedBytes: blob.size,
          totalBytes: blob.size,
        });
      }
      if (mounted.current && !handle.signal.aborted) {
        setStatus("rasterExportComplete");
      }
    } catch (error) {
      if (!handle.signal.aborted) {
        const errKey =
          error instanceof RangeError
            ? "rasterExportOutputLimit"
            : "rasterExportFailed";
        if (op) operationClient?.fail(op.id, errKey);
        if (mounted.current) {
          setStatus(errKey);
        }
      }
    } finally {
      if (operation.current === handle) {
        operation.current = null;
      }
      handle.release();
    }
  }

  function onDialogKeyDown(event: React.KeyboardEvent<HTMLDialogElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
      return;
    }
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = getFocusableElements(dialog);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    if (event.shiftKey) {
      if (!active || active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }

  const isErrorStatus =
    status === "rasterExportFailed" || status === "rasterExportOutputLimit";

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-auto min-h-7 min-w-0 whitespace-normal"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? region : undefined}
        aria-busy={phase !== "idle" || undefined}
        disabled={busy || slot.busy}
        onClick={(event) => {
          if (busy || slot.busy) return;
          previousFocus.current = event.currentTarget;
          setFormat("png");
          setWidth(String(original.width));
          setHeight(String(original.height));
          setLocked(true);
          setQuality(90);
          setStatus("");
          setOpen(true);
        }}
      >
        {msg("rasterExportTitle")}
      </Button>
      {open && (
        <dialog
          ref={dialogRef}
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="fixed inset-0 z-50 m-auto max-h-[90vh] w-[calc(100%-1.5rem)] max-w-xs overflow-y-auto rounded-md border border-border bg-background p-0 text-xs text-foreground shadow-lg backdrop:bg-black/50"
          onCancel={(event) => {
            event.preventDefault();
            closeDialog();
          }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDialog();
          }}
          onKeyDown={onDialogKeyDown}
        >
          <form
            id={region}
            aria-label={msg("rasterExportTitle")}
            className="space-y-2.5 p-3"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 id={titleId} className="text-sm font-medium">
                {msg("rasterExportTitle")}
              </h2>
            </div>
            <fieldset disabled={busy || slot.busy} className="space-y-2.5">
              <label className="flex items-center justify-between gap-2">
                <span>{msg("rasterExportFormat")}</span>
                <select
                  ref={formatRef}
                  className="rounded border border-input bg-background px-2 py-1"
                  value={format}
                  onChange={(event) =>
                    setFormat(event.currentTarget.value as RasterExportFormat)
                  }
                >
                  {Object.entries(rasterExportFormats).map(([key, value]) => (
                    <option key={key} value={key}>
                      {value.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label
                  className="min-w-0 space-y-1"
                  htmlFor={`${region}-width`}
                >
                  <span>{msg("rasterExportWidth")}</span>
                  <Input
                    id={`${region}-width`}
                    type="number"
                    min={1}
                    max={original.width}
                    value={width}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      setWidth(value);
                      if (locked)
                        setHeight(
                          value
                            ? String(
                                Math.max(
                                  1,
                                  Math.round(
                                    (Number(value) * original.height) /
                                      original.width,
                                  ),
                                ),
                              )
                            : "",
                        );
                    }}
                  />
                </label>
                <label
                  className="min-w-0 space-y-1"
                  htmlFor={`${region}-height`}
                >
                  <span>{msg("rasterExportHeight")}</span>
                  <Input
                    id={`${region}-height`}
                    type="number"
                    min={1}
                    max={original.height}
                    value={height}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      setHeight(value);
                      if (locked)
                        setWidth(
                          value
                            ? String(
                                Math.max(
                                  1,
                                  Math.round(
                                    (Number(value) * original.width) /
                                      original.height,
                                  ),
                                ),
                              )
                            : "",
                        );
                    }}
                  />
                </label>
              </div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="accent-[#1186ce]"
                  checked={locked}
                  onChange={(event) => {
                    const next = event.currentTarget.checked;
                    setLocked(next);
                    if (next)
                      setHeight(
                        width
                          ? String(
                              Math.max(
                                1,
                                Math.round(
                                  (output.width * original.height) /
                                    original.width,
                                ),
                              ),
                            )
                          : "",
                      );
                  }}
                />
                {msg("rasterExportAspect")}
              </label>
              {format !== "png" && (
                <label className="flex items-center gap-2">
                  <span>{msg("rasterExportQuality")}</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={quality}
                    className="min-w-0 flex-1 accent-[#1186ce]"
                    onChange={(event) =>
                      setQuality(Number(event.currentTarget.value))
                    }
                  />
                  <span className="w-8 text-right tabular-nums">
                    {quality}%
                  </span>
                </label>
              )}
              {format === "jpeg" && (
                <p className="text-muted">
                  {msg("rasterExportJpegBackground")}
                </p>
              )}
            </fieldset>
            <div className="space-y-0.5 rounded bg-muted/40 p-2">
              <p className="font-medium">{msg("rasterExportOutput")}</p>
              <p className="break-all text-muted">
                {valid
                  ? `${output.width} × ${output.height} · ${filename}`
                  : msg("rasterExportSizeError")}
              </p>
            </div>
            {status && (
              <p
                role={isErrorStatus ? "alert" : "status"}
                aria-live={isErrorStatus ? "assertive" : "polite"}
                className="text-muted"
              >
                {msg(status)}
              </p>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={closeDialog}
              >
                {msg("cancelBatch")}
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={busy || slot.busy || !valid}
              >
                {msg("rasterExportTitle")}
              </Button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}
