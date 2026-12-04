import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  encodeRasterExport,
  type RasterExportFormat,
  type RasterSize,
  rasterExportFilename,
  rasterExportFormats,
  rasterExportSize,
} from "../../lib/rendering/raster-export";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function RasterExport({
  source,
  original,
  name,
  busy,
  setBusy,
  beforeEncode,
  confirmCurrent,
}: {
  source: Blob;
  original: RasterSize;
  name: string;
  busy: boolean;
  setBusy(busy: boolean): void;
  beforeEncode?: (() => Promise<void>) | undefined;
  confirmCurrent(signal: AbortSignal): Promise<void>;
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
  const formatRef = useRef<HTMLSelectElement>(null);
  const operation = useRef<AbortController | null>(null);

  useLayoutEffect(
    () => () => {
      if (!operation.current) return;
      operation.current.abort();
      operation.current = null;
      setBusy(false);
    },
    [setBusy],
  );

  const closeDialog = useCallback(() => {
    if (operation.current) {
      operation.current.abort();
      operation.current = null;
      setBusy(false);
    }
    setOpen(false);
    setStatus("");
    queueMicrotask(() => previousFocus.current?.focus());
  }, [setBusy]);

  useEffect(() => {
    if (!open) return;
    formatRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, closeDialog]);

  const output = { width: Number(width), height: Number(height) };
  const valid = rasterExportSize(original, output);
  const filename = valid ? rasterExportFilename(name, format, output) : "";

  async function save() {
    if (!valid || busy || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setStatus("rasterExportProcessing");
    try {
      await beforeEncode?.();
      controller.signal.throwIfAborted();
      const blob = await encodeRasterExport(
        source,
        original,
        output,
        format,
        quality / 100,
        controller.signal,
      );
      await confirmCurrent(controller.signal);
      controller.signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      try {
        const id = await chrome.downloads.download({
          url,
          filename,
          conflictAction: "uniquify",
        });
        await waitForDownloadCompletion(id, controller.signal);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (!controller.signal.aborted) setStatus("rasterExportComplete");
    } catch (error) {
      if (!controller.signal.aborted) {
        setStatus(
          error instanceof RangeError
            ? "rasterExportOutputLimit"
            : "rasterExportFailed",
        );
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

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
        disabled={busy}
        onClick={(event) => {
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
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeDialog();
          }}
        >
          <form
            id={region}
            aria-label={msg("rasterExportTitle")}
            className="max-h-[90vh] w-full max-w-xs space-y-2.5 overflow-y-auto rounded-md border border-border bg-background p-3 text-xs shadow-lg"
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
            <fieldset disabled={busy} className="space-y-2.5">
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
              <p role="status" className="text-muted">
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
                disabled={busy || !valid}
              >
                {msg("rasterExportTitle")}
              </Button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
