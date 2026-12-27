import {
  Box,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Grid3x3,
  Layers,
  Maximize2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createModelProgressStore } from "../../lib/assets/model-progress";
import { createModelViewer } from "../../lib/rendering/model-viewer";
import { assetWorker } from "../../lib/workers/client";
import type { ModelFormat } from "../../types/asset";
import { Button } from "../ui/button";
import { ModelLoadProgress } from "./model-load-progress";

const msg = (key: string, substitutions?: string | string[]) =>
  chrome.i18n.getMessage(key, substitutions);
type Viewer = Awaited<ReturnType<typeof createModelViewer>>;

/** Playback ticks ten times a second. Keep them out of the mesh list. */
function createPlaybackStore() {
  let state = { time: 0, playing: false };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(time: number, playing: boolean) {
      if (state.time === time && state.playing === playing) return;
      state = { time, playing };
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export default function ModelViewer({
  blob,
  format,
  prepared = false,
  texturesReduced = false,
  beforeRender,
  onSnapshot,
  onClose,
}: {
  blob: Blob;
  format: ModelFormat;
  /** Earlier load steps already filled most of the progress bar. */
  prepared?: boolean | undefined;
  texturesReduced?: boolean | undefined;
  beforeRender?: (() => Promise<void>) | undefined;
  onSnapshot?: ((png: Blob) => void) | undefined;
  onClose?: (() => void) | undefined;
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
  const [playback] = useState(createPlaybackStore);
  const [progress] = useState(createModelProgressStore);
  const [resized, setResized] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setResized(false);
    const report = (completed: number) => {
      if (!signal.aborted)
        progress.set({
          stage: "open",
          completed,
          total: 1,
          ...(prepared ? {} : { from: 0 }),
        });
    };
    report(0);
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
        report(0.1);
        await beforeRender?.();
        signal.throwIfAborted();
        const instance = await createModelViewer(
          element,
          blob,
          signal,
          (next, active) => {
            if (signal.aborted) return;
            playback.set(next, active);
          },
          () => {
            if (signal.aborted) return;
            setViewer(null);
            setError("modelViewerContextLost");
          },
          admission,
          report,
        );
        if (!signal.aborted) {
          setResized(admission.textureLimit !== undefined);
          setWireframe(false);
          setGrid(false);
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
        // A lost context has already reported its own reason.
        if (!signal.aborted)
          setError((reason) => reason || "modelViewerUnavailable");
      }
    })();
    return () => controller.abort();
  }, [blob, format, prepared, beforeRender, playback, progress]);

  const selectedMesh = viewer?.meshes[mesh];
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
      <div className="relative h-72 overflow-hidden rounded-lg border border-border asset-preview-background">
        <section
          ref={host}
          className="absolute inset-0"
          aria-label={msg("modelViewerTitle")}
        />
        {viewer && (
          <div
            role="toolbar"
            aria-label={msg("modelViewerTitle")}
            className="absolute left-2 top-2 z-10 inline-flex items-center gap-0.5 rounded-lg border border-border/75 bg-background/80 p-0.5 shadow-xs backdrop-blur-sm"
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 rounded-md text-foreground hover:bg-accent/90"
              aria-label={msg("modelViewerFit")}
              tooltip={msg("modelViewerFit")}
              onClick={() => viewer.fit()}
            >
              <Maximize2 size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 rounded-md border border-transparent text-foreground hover:bg-accent/90 aria-pressed:border-[#1186ce]/45 aria-pressed:bg-[#1186ce]/15 aria-pressed:text-[#1186ce] dark:aria-pressed:bg-[#1186ce]/25 dark:aria-pressed:text-[#5cc0ff]"
              aria-pressed={wireframe}
              aria-label={msg("modelViewerWireframe")}
              tooltip={msg("modelViewerWireframe")}
              onClick={() => {
                const next = !wireframe;
                viewer.wireframe(next);
                setWireframe(next);
              }}
            >
              <Box size={14} aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 rounded-md border border-transparent text-foreground hover:bg-accent/90 aria-pressed:border-[#1186ce]/45 aria-pressed:bg-[#1186ce]/15 aria-pressed:text-[#1186ce] dark:aria-pressed:bg-[#1186ce]/25 dark:aria-pressed:text-[#5cc0ff]"
              aria-pressed={grid}
              aria-label={msg("modelViewerGrid")}
              tooltip={msg("modelViewerGrid")}
              onClick={() => {
                const next = !grid;
                viewer.grid(next);
                setGrid(next);
              }}
            >
              <Grid3x3 size={14} aria-hidden="true" />
            </Button>
          </div>
        )}
        {onClose && (
          <div className="absolute right-2 top-2 z-10">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 rounded-lg border border-border/75 bg-background/80 text-foreground shadow-xs backdrop-blur-sm hover:bg-background"
              aria-label={msg("modelViewerClose")}
              aria-expanded={true}
              tooltip={msg("modelViewerClose")}
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
        )}
        {!viewer && !error && (
          <div className="absolute inset-0">
            <ModelLoadProgress store={progress} />
          </div>
        )}
        {!viewer && error && (
          <p
            role="status"
            className="absolute bottom-2.5 left-2.5 max-w-[calc(100%-20px)] rounded-md border border-border/80 bg-background/90 px-2.5 py-1 text-xs text-foreground shadow-xs backdrop-blur-sm"
          >
            {msg(error)}
          </p>
        )}
      </div>
      {viewer && (texturesReduced || resized) && (
        <p className="text-xs text-muted">
          {msg("modelTexturesReducedNotice")}
        </p>
      )}
      {viewer && (
        <>
          {viewer.clips.length > 0 && (
            <AnimationControls
              key={viewer.clips[0]?.id}
              viewer={viewer}
              playback={playback}
            />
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

function AnimationControls({
  viewer,
  playback,
}: {
  viewer: Viewer;
  playback: ReturnType<typeof createPlaybackStore>;
}) {
  const [clip, setClip] = useState(0);
  const [loop, setLoop] = useState(true);
  const { time, playing } = useSyncExternalStore(
    playback.subscribe,
    playback.get,
  );
  const selectedClip = viewer.clips[clip];
  if (!selectedClip) return null;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-accent/35 p-2 text-xs dark:bg-accent/25">
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={
              playing
                ? "size-7 rounded-md bg-[#1186ce] text-white hover:bg-[#0f74b4] hover:text-white"
                : "size-7 rounded-md bg-[#1186ce]/12 text-[#1186ce] hover:bg-[#1186ce]/20 hover:text-[#1186ce] dark:bg-[#1186ce]/20 dark:text-[#5cc0ff] dark:hover:bg-[#1186ce]/30"
            }
            aria-pressed={playing}
            aria-label={msg(playing ? "modelViewerPause" : "modelViewerPlay")}
            tooltip={msg(playing ? "modelViewerPause" : "modelViewerPlay")}
            onClick={() => viewer.setPlaying(!playing)}
          >
            {playing ? (
              <Pause size={14} aria-hidden="true" />
            ) : (
              <Play
                size={14}
                className="translate-x-[0.5px]"
                aria-hidden="true"
              />
            )}
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 rounded-md text-foreground hover:bg-accent"
            aria-label={msg("modelViewerRestart")}
            tooltip={msg("modelViewerRestart")}
            onClick={() => viewer.scrub(0)}
          >
            <RotateCcw size={13.5} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-7 rounded-md border border-transparent text-muted hover:bg-accent hover:text-foreground aria-pressed:border-[#1186ce]/40 aria-pressed:bg-[#1186ce]/15 aria-pressed:text-[#1186ce] dark:aria-pressed:bg-[#1186ce]/25 dark:aria-pressed:text-[#5cc0ff]"
            aria-pressed={loop}
            aria-label={msg("modelViewerLoop")}
            tooltip={msg("modelViewerLoop")}
            onClick={() => {
              const next = !loop;
              setLoop(next);
              viewer.setLoop(next);
            }}
          >
            <Repeat size={13.5} aria-hidden="true" />
          </Button>
        </div>
        <div className="relative min-w-0 flex-1">
          <select
            aria-label={msg("modelAnimations")}
            value={clip}
            title={selectedClip.name}
            className="h-7 w-full appearance-none truncate rounded-md border border-border/80 bg-background/90 pl-2 pr-6 text-xs font-medium text-foreground transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
          <ChevronDown
            size={13}
            className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
        </div>
        <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-muted">
          <span className="font-medium text-foreground">{time.toFixed(2)}</span>
          <span className="mx-0.5 text-muted/70">/</span>
          <span>{selectedClip.duration.toFixed(2)}s</span>
        </span>
      </div>
      <input
        type="range"
        aria-label={msg("modelViewerTimeline")}
        min={0}
        max={selectedClip.duration}
        step={0.001}
        value={time}
        className="block h-1.5 w-full cursor-pointer accent-[#1186ce] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        onChange={(event) => viewer.scrub(Number(event.currentTarget.value))}
      />
    </div>
  );
}
