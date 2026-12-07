import { ChevronRight, Eye, EyeOff, Layers } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createModelViewer } from "../../lib/rendering/model-viewer";
import { assetWorker } from "../../lib/workers/client";
import type { ModelFormat } from "../../types/asset";
import { Button } from "../ui/button";

const msg = (key: string, substitutions?: string | string[]) =>
  chrome.i18n.getMessage(key, substitutions);
type Viewer = Awaited<ReturnType<typeof createModelViewer>>;

export default function ModelViewer({
  blob,
  format,
  beforeRender,
  onSnapshot,
}: {
  blob: Blob;
  format: ModelFormat;
  beforeRender?: (() => Promise<void>) | undefined;
  onSnapshot?: ((png: Blob) => void) | undefined;
}) {
  const host = useRef<HTMLDivElement>(null);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [error, setError] = useState("");
  const [wireframe, setWireframe] = useState(false);
  const [grid, setGrid] = useState(false);
  const [mesh, setMesh] = useState(0);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [clip, setClip] = useState(0);
  const [loop, setLoop] = useState(true);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const admission = await assetWorker.run(
          { operation: "model.render-admission", blob, format },
          signal,
        );
        if (signal.aborted) return;
        if (!admission.allowed) {
          setError(`modelViewer_${admission.reason}`);
          return;
        }
        await beforeRender?.();
        signal.throwIfAborted();
        const instance = await createModelViewer(
          element,
          blob,
          signal,
          (next, active) => {
            if (signal.aborted) return;
            setTime(next);
            setPlaying(active);
          },
          () => {
            if (signal.aborted) return;
            setViewer(null);
            setError("modelViewerContextLost");
          },
          admission,
        );
        if (!signal.aborted) {
          setMesh(0);
          setHidden(new Set());
          setViewer(instance);
          const deliverSnapshot = onSnapshotRef.current;
          if (deliverSnapshot) {
            void instance
              .captureSnapshot()
              .then((png) => {
                if (png && !signal.aborted) deliverSnapshot(png);
              })
              .catch(() => {});
          }
        }
      } catch {
        if (!signal.aborted) setError("modelViewerUnavailable");
      }
    })();
    return () => controller.abort();
  }, [blob, format, beforeRender]);

  const selectedMesh = viewer?.meshes[mesh];
  const selectedClip = viewer?.clips[clip];
  const meshCount = viewer?.meshes.length ?? 0;
  const visibleCount = meshCount - hidden.size;

  function toggleMesh(index: number) {
    if (!viewer) return;
    const next = new Set(hidden);
    const show = next.has(index);
    viewer.meshVisible(index, show);
    if (show) next.delete(index);
    else next.add(index);
    setHidden(next);
  }

  function setAllMeshes(show: boolean) {
    if (!viewer) return;
    const next = new Set<number>();
    viewer.meshes.forEach((_, index) => {
      viewer.meshVisible(index, show);
      if (!show) next.add(index);
    });
    setHidden(next);
  }

  return (
    <div className="space-y-2">
      <div className="relative h-72 overflow-hidden rounded border border-border asset-preview-background">
        <section
          ref={host}
          className="absolute inset-0"
          aria-label={msg("modelViewerTitle")}
        />
        {!viewer && (
          <p
            role="status"
            className="absolute inset-x-3 top-3 rounded bg-background px-2 py-1 text-sm"
          >
            {msg(error || "previewLoading")}
          </p>
        )}
      </div>
      {viewer && (
        <>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => viewer.fit()}>
              {msg("modelViewerFit")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              aria-pressed={wireframe}
              onClick={() => {
                viewer.wireframe(!wireframe);
                setWireframe(!wireframe);
              }}
            >
              {msg("modelViewerWireframe")}
            </Button>
            <Button
              variant="outline"
              size="sm"
              aria-pressed={grid}
              onClick={() => {
                viewer.grid(!grid);
                setGrid(!grid);
              }}
            >
              {msg("modelViewerGrid")}
            </Button>
          </div>
          {selectedClip && (
            <div className="space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={msg("modelAnimations")}
                  value={clip}
                  className="max-w-40 rounded border border-border bg-background p-1"
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value);
                    setClip(next);
                    viewer.selectClip(next);
                  }}
                >
                  {viewer.clips.map((item, index) => (
                    <option key={item.id} value={index}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => viewer.setPlaying(!playing)}
                >
                  {msg(playing ? "modelViewerPause" : "modelViewerPlay")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => viewer.scrub(0)}
                >
                  {msg("modelViewerRestart")}
                </Button>
                <label className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={loop}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setLoop(checked);
                      viewer.setLoop(checked);
                    }}
                  />
                  {msg("modelViewerLoop")}
                </label>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  aria-label={msg("modelViewerTimeline")}
                  min={0}
                  max={selectedClip.duration}
                  step={0.001}
                  value={time}
                  className="min-w-0 flex-1"
                  onChange={(event) =>
                    viewer.scrub(Number(event.currentTarget.value))
                  }
                />
                <span>
                  {time.toFixed(2)} / {selectedClip.duration.toFixed(2)} s
                </span>
              </div>
            </div>
          )}
          {selectedMesh && (
            <details className="group rounded-md border border-border text-xs">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <ChevronRight
                  size={13}
                  className="shrink-0 transition-transform group-open:rotate-90"
                  aria-hidden="true"
                />
                <Layers size={14} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {msg("modelViewerScene")}
                </span>
                <span className="shrink-0 text-muted tabular-nums">
                  {msg("modelViewerMeshCount", [
                    String(visibleCount),
                    String(meshCount),
                  ])}
                </span>
              </summary>
              <div className="space-y-2 border-t border-border p-1.5">
                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-auto text-muted tabular-nums">
                    {msg("modelViewerHiddenCount", String(hidden.size))}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={hidden.size === 0}
                    onClick={() => setAllMeshes(true)}
                  >
                    {msg("modelViewerShowAll")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={visibleCount === 0}
                    onClick={() => setAllMeshes(false)}
                  >
                    {msg("modelViewerHideAll")}
                  </Button>
                </div>
                <ul
                  aria-label={msg("modelMeshes")}
                  className="max-h-[240px] space-y-0.5 overflow-y-auto overscroll-contain"
                >
                  {viewer.meshes.map((item, index) => {
                    const isHidden = hidden.has(index);
                    return (
                      <li
                        key={item.id}
                        className="flex min-w-0 items-center gap-1"
                      >
                        <Button
                          type="button"
                          size="sm"
                          variant="filter"
                          className="min-w-0 flex-1 justify-start px-1.5 font-normal"
                          aria-pressed={mesh === index}
                          aria-label={msg("modelViewerSelectMesh", [
                            String(index + 1),
                            item.name,
                          ])}
                          title={item.name}
                          onClick={() => setMesh(index)}
                        >
                          <span className="shrink-0 text-muted tabular-nums">
                            {String(index + 1).padStart(2, "0")}
                          </span>
                          <span
                            className={
                              isHidden
                                ? "min-w-0 truncate text-muted line-through"
                                : "min-w-0 truncate"
                            }
                          >
                            {"↳ ".repeat(Math.min(item.depth, 8))}
                            {item.name}
                          </span>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={
                            isHidden
                              ? "size-7 shrink-0 px-0 text-[#856000] dark:text-[#ffcd49]"
                              : "size-7 shrink-0 px-0"
                          }
                          aria-pressed={!isHidden}
                          aria-label={msg("modelViewerMeshVisibility", [
                            String(index + 1),
                            item.name,
                          ])}
                          tooltip={msg(
                            isHidden
                              ? "modelViewerShowMesh"
                              : "modelViewerHideMesh",
                          )}
                          onClick={() => toggleMesh(index)}
                        >
                          {isHidden ? (
                            <EyeOff size={15} aria-hidden="true" />
                          ) : (
                            <Eye size={15} aria-hidden="true" />
                          )}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
                <dl className="space-y-0.5 border-t border-border px-1.5 pt-2">
                  <dt className="text-muted">{msg("modelMaterials")}</dt>
                  <dd className="break-words">
                    {selectedMesh.materials.join(", ")}
                  </dd>
                  {selectedMesh.textures.length > 0 && (
                    <>
                      <dt className="text-muted">{msg("modelTextures")}</dt>
                      <dd className="break-words">
                        {selectedMesh.textures.join(", ")}
                      </dd>
                    </>
                  )}
                </dl>
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
