import { useEffect, useRef, useState } from "react";
import { createModelViewer } from "../../lib/rendering/model-viewer";
import { assetWorker } from "../../lib/workers/client";
import type { ModelFormat } from "../../types/asset";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);
type Viewer = Awaited<ReturnType<typeof createModelViewer>>;

export default function ModelViewer({
  blob,
  format,
  beforeRender,
}: {
  blob: Blob;
  format: ModelFormat;
  beforeRender?: (() => Promise<void>) | undefined;
}) {
  const host = useRef<HTMLDivElement>(null);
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
          admission.meshopt,
        );
        if (!signal.aborted) setViewer(instance);
      } catch {
        if (!signal.aborted) setError("modelViewerUnavailable");
      }
    })();
    return () => controller.abort();
  }, [blob, format, beforeRender]);

  const selectedMesh = viewer?.meshes[mesh];
  const selectedClip = viewer?.clips[clip];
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
            <details className="space-y-2 text-xs">
              <summary className="cursor-pointer">
                {msg("modelViewerScene")}
              </summary>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={msg("modelMeshes")}
                  value={mesh}
                  className="max-w-48 rounded border border-border bg-background p-1"
                  onChange={(event) =>
                    setMesh(Number(event.currentTarget.value))
                  }
                >
                  {viewer.meshes.map((item, index) => (
                    <option key={item.id} value={index}>
                      {"↳ ".repeat(Math.min(item.depth, 8))}
                      {item.name}
                    </option>
                  ))}
                </select>
                <label className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={!hidden.has(mesh)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      viewer.meshVisible(mesh, checked);
                      const next = new Set(hidden);
                      if (checked) next.delete(mesh);
                      else next.add(mesh);
                      setHidden(next);
                    }}
                  />
                  {msg("modelViewerVisible")}
                </label>
              </div>
              <dl>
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
            </details>
          )}
        </>
      )}
    </div>
  );
}
