import { Download, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { saveBlobUrl } from "../../lib/assets/export";
import { createGpuSession, type GpuSession } from "../../lib/gpu/devtools";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import type { GpuSnapshot } from "../../types/gpu";
import { Button } from "../ui/button";

const msg = (key: string, sub?: string) => chrome.i18n.getMessage(key, sub);

export function GpuInspector() {
  const [snapshot, setSnapshot] = useState<GpuSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const session = useRef<GpuSession | null>(null);
  const urlsRef = useRef(new ObjectUrlRegistry());

  useEffect(() => {
    const urls = urlsRef.current;
    const instance = createGpuSession(setSnapshot, setBusy);
    session.current = instance;
    return () => {
      instance.dispose();
      session.current = null;
      urls.dispose();
    };
  }, []);

  function exportJson() {
    if (!snapshot) return;
    const payload = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        note: "FrilLens GPU diagnostic snapshot. Confirmed measurements only; OffscreenCanvas workers and pre-existing unhooked contexts are not included.",
        ...snapshot,
      },
      null,
      2,
    );
    const blob = new Blob([payload], {
      type: "application/json;charset=utf-8",
    });
    const url = urlsRef.current.create(blob);
    try {
      saveBlobUrl(url, "frillens-gpu-diagnostics.json");
    } finally {
      urlsRef.current.scheduleRevoke(url, 1000);
    }
  }

  const capturing = snapshot?.capture?.active === true;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <h2 className="font-medium">{msg("gpuTitle")}</h2>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void session.current?.measureTiming()}
          >
            {msg("gpuMeasureTiming")}
          </Button>
          {capturing ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="border-[#1186ce]"
              disabled={busy}
              onClick={() => void session.current?.stopCapture()}
            >
              {msg("gpuStopCapture")}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void session.current?.startCapture()}
            >
              {msg("gpuStartCapture")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void session.current?.scan()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {msg("gpuScan")}
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted">{msg("gpuHint")}</p>

      {busy && <p role="status">{msg("previewLoading")}</p>}

      {!snapshot && !busy && (
        <p className="py-8 text-center text-sm text-muted">{msg("gpuIdle")}</p>
      )}

      {snapshot && (
        <div className="space-y-4">
          <div className="space-y-1">
            <h3 className="text-xs font-medium">{msg("gpuCapabilities")}</h3>
            <dl className="grid grid-cols-2 gap-1 text-xs sm:grid-cols-4">
              {(
                [
                  ["Canvas 2D", snapshot.capabilities.canvas2d],
                  ["WebGL", snapshot.capabilities.webgl],
                  ["WebGL2", snapshot.capabilities.webgl2],
                  ["WebGPU", snapshot.capabilities.webgpu],
                ] as const
              ).map(([label, supported]) => (
                <div
                  key={label}
                  className="flex justify-between gap-2 rounded border border-border px-2 py-1"
                >
                  <dt className="text-muted">{label}</dt>
                  <dd>{msg(supported ? "gpuSupported" : "gpuUnsupported")}</dd>
                </div>
              ))}
            </dl>
          </div>

          {snapshot.timing && (
            <div className="space-y-1">
              <h3 className="text-xs font-medium">{msg("gpuTimingTitle")}</h3>
              <dl className="grid grid-cols-2 gap-1 text-xs sm:grid-cols-4">
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">FPS</dt>
                  <dd>{snapshot.timing.fps}</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuAvgFrame")}</dt>
                  <dd>{snapshot.timing.avgFrameMs}ms</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuMinMaxFrame")}</dt>
                  <dd>
                    {snapshot.timing.minFrameMs} / {snapshot.timing.maxFrameMs}
                    ms
                  </dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuSampleFrames")}</dt>
                  <dd>{snapshot.timing.sampleFrames}</dd>
                </div>
              </dl>
            </div>
          )}

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium">
                {msg("gpuCanvases", String(snapshot.canvases.length))}
              </h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={exportJson}
              >
                <Download size={14} aria-hidden="true" />
                {msg("gpuExport")}
              </Button>
            </div>
            {snapshot.canvases.length === 0 ? (
              <p className="text-xs text-muted">{msg("gpuNoCanvases")}</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {snapshot.canvases.map((c) => (
                  <li
                    key={c.index}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-border px-2 py-1.5"
                  >
                    <span className="font-medium">
                      canvas #{c.index + 1} · {c.width}×{c.height} (CSS{" "}
                      {c.clientWidth}×{c.clientHeight})
                    </span>
                    <span className="text-muted">
                      {c.contextKind === "unobserved"
                        ? msg("gpuContextUnobserved")
                        : c.contextKind.toUpperCase()}
                      {c.contextLost ? ` · ${msg("gpuContextLost")}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {snapshot.capture && (
            <div className="space-y-2 border-t border-border pt-3">
              <h3 className="text-xs font-medium">
                {msg(
                  snapshot.capture.active
                    ? "gpuCaptureActive"
                    : "gpuCaptureStopped",
                )}
              </h3>
              <dl className="grid grid-cols-2 gap-1 text-xs sm:grid-cols-3">
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuDrawCalls")}</dt>
                  <dd>{snapshot.capture.drawCalls}</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuClears")}</dt>
                  <dd>{snapshot.capture.clears}</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuBuffers")}</dt>
                  <dd>{snapshot.capture.buffersCreated}</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuTextures")}</dt>
                  <dd>{snapshot.capture.texturesCreated}</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuPipelines")}</dt>
                  <dd>{snapshot.capture.programsOrPipelinesCreated}</dd>
                </div>
                <div className="flex justify-between gap-2 border-b border-border py-1">
                  <dt className="text-muted">{msg("gpuFramesRecorded")}</dt>
                  <dd>{snapshot.capture.framesRecorded}</dd>
                </div>
              </dl>
            </div>
          )}

          <p className="text-xs text-muted">{msg("gpuNotice")}</p>
        </div>
      )}
    </section>
  );
}
