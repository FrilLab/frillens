import { useId, useLayoutEffect, useRef, useState } from "react";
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
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<RasterExportFormat>("png");
  const [width, setWidth] = useState(String(original.width));
  const [height, setHeight] = useState(String(original.height));
  const [locked, setLocked] = useState(true);
  const [quality, setQuality] = useState(90);
  const [status, setStatus] = useState("");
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
    } catch {
      if (!controller.signal.aborted) setStatus("rasterExportFailed");
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex justify-end">
        <Button
          size="sm"
          variant="filter"
          className="h-6 px-2 text-xs"
          aria-expanded={open}
          aria-controls={open ? region : undefined}
          disabled={busy}
          onClick={() => {
            setOpen(!open);
            setStatus("");
          }}
        >
          {msg("rasterExportTitle")}
        </Button>
      </div>
      {open && (
        <form
          id={region}
          aria-label={msg("rasterExportTitle")}
          className="space-y-2 rounded border border-border p-2 text-xs"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset disabled={busy} className="space-y-2">
            <label className="flex items-center gap-2">
              {msg("rasterExportFormat")}
              <select
                className="rounded border border-input bg-background p-1"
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
              <label className="min-w-0" htmlFor={`${region}-width`}>
                {msg("rasterExportWidth")}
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
              <label className="min-w-0" htmlFor={`${region}-height`}>
                {msg("rasterExportHeight")}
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
                {msg("rasterExportQuality")}
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={quality}
                  onChange={(event) =>
                    setQuality(Number(event.currentTarget.value))
                  }
                />
                <span>{quality}%</span>
              </label>
            )}
            {format === "jpeg" && (
              <p className="text-muted">{msg("rasterExportJpegBackground")}</p>
            )}
          </fieldset>
          <p className="break-all text-muted">
            {valid
              ? `${output.width} × ${output.height} · ${filename}`
              : msg("rasterExportSizeError")}
          </p>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={busy || !valid}
          >
            {msg("rasterExportTitle")}
          </Button>
          {status && (
            <p role="status" className="text-muted">
              {msg(status)}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
