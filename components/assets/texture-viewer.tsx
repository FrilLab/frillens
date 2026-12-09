import { Download, LoaderCircle, Pause, Play } from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import {
  type AnimationFrames,
  isAnimationCandidate,
  openAnimationFrames,
} from "../../lib/rendering/animation-frames";
import {
  projectTexture,
  type TextureChannel,
  texturePixels,
  textureSnapshotFilename,
} from "../../lib/rendering/texture-view";
import { encodeCanvasPreview } from "../../lib/runtime/native-preview";
import type { Asset } from "../../types/asset";
import type { SemanticClassification } from "../../types/semantic";
import { Button } from "../ui/button";

const MaterialPreview = lazy(() => import("./material-preview"));
const msg = (key: string) => chrome.i18n.getMessage(key);
const channels: TextureChannel[] = ["rgb", "red", "green", "blue", "alpha"];

export default function TextureViewer({
  blob,
  name,
  onClose,
  textureUsage,
  textureRole,
  semantic,
  beforeMaterialRender,
}: {
  blob: Blob;
  name: string;
  onClose?: () => void;
  textureUsage?: Asset["textureUsage"];
  textureRole?: Asset["textureRole"];
  semantic?: SemanticClassification | undefined;
  beforeMaterialRender?: (() => Promise<void>) | undefined;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [level, setLevel] = useState(0);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [animation, setAnimation] = useState<{
    blob: Blob;
    frames: AnimationFrames | null;
    fallback: boolean;
  } | null>(null);
  const animationReady =
    !isAnimationCandidate(blob.type) || animation?.blob === blob;
  const animationFrames = animation?.blob === blob ? animation.frames : null;
  const frameCount = animationFrames?.count ?? 1;
  const [decoded, setDecoded] = useState<{
    blob: Blob;
    level: number;
    frame: number;
    duration: number;
    texture: Awaited<ReturnType<typeof texturePixels>>;
  } | null>(null);
  const texture =
    decoded?.blob === blob && decoded.level === level ? decoded.texture : null;
  const frameReady = Boolean(texture && decoded?.frame === frame);
  const [materialOpen, setMaterialOpen] = useState(false);
  const materialAvailable = Boolean(
    texture &&
      frameReady &&
      frameCount === 1 &&
      !animationFrames &&
      !(animation?.blob === blob && animation.fallback) &&
      (texture.encoding === "hdr" ||
        ["image/png", "image/jpeg", "image/webp", "image/ktx2"].includes(
          blob.type,
        )),
  );
  const materialActive = materialOpen && materialAvailable;
  const [channel, setChannel] = useState<TextureChannel>("rgb");
  const [exposure, setExposure] = useState(0);
  const [zoom, setZoom] = useState(0);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const downloadOperation = useRef<AbortController | null>(null);
  useEffect(() => {
    void blob;
    return () => {
      downloadOperation.current?.abort();
      downloadOperation.current = null;
    };
  }, [blob]);

  async function downloadSnapshot() {
    const element = canvas.current;
    if (!texture || !element || !frameReady || downloadOperation.current)
      return;
    if (element.width !== texture.width || element.height !== texture.height)
      return;
    setPlaying(false);
    const controller = new AbortController();
    downloadOperation.current = controller;
    setSaving(true);
    setSaveError(false);
    try {
      // Encode the actual rendered projection, not the original file or CSS zoom.
      const png = await encodeCanvasPreview(
        () =>
          new Promise<Blob>((resolve, reject) => {
            element.toBlob((result) => {
              if (result) resolve(result);
              else reject(new Error("PNG encoding failed"));
            }, "image/png");
          }),
        controller.signal,
        10_000,
      );
      controller.signal.throwIfAborted();
      // Two million RGBA pixels plus PNG overhead stay within this output cap.
      if (png.type !== "image/png" || png.size > 9 * 1024 * 1024)
        throw new Error("PNG output unavailable");
      const url = URL.createObjectURL(png);
      try {
        const id = await chrome.downloads.download({
          url,
          filename: textureSnapshotFilename(
            name,
            channel,
            level,
            frameCount > 1 ? frame : undefined,
          ),
          conflictAction: "uniquify",
        });
        await waitForDownloadCompletion(id, controller.signal);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      if (!controller.signal.aborted) setSaveError(true);
    } finally {
      if (downloadOperation.current === controller) {
        downloadOperation.current = null;
        if (!controller.signal.aborted) setSaving(false);
      }
    }
  }

  useEffect(() => {
    setPlaying(false);
    setFrame(0);
    setMaterialOpen(false);
    if (!isAnimationCandidate(blob.type)) return;
    const controller = new AbortController();
    let opened: AnimationFrames | null = null;
    void openAnimationFrames(blob, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) result.frames?.close();
        else {
          opened = result.frames;
          setAnimation({ blob, ...result });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setAnimation({ blob, frames: null, fallback: true });
      });
    return () => {
      controller.abort();
      opened?.close();
      opened = null;
    };
  }, [blob]);

  useEffect(() => {
    if (!animationReady) return;
    const controller = new AbortController();
    setError("");
    const request = animationFrames
      ? animationFrames.read(frame, controller.signal)
      : texturePixels(blob, level, controller.signal).then((texture) => ({
          ...texture,
          duration: 100,
        }));
    void request
      .then((result) => {
        if (!controller.signal.aborted)
          setDecoded({
            blob,
            level,
            frame,
            duration: result.duration,
            texture: result,
          });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPlaying(false);
        if (animationFrames) {
          animationFrames.close();
          setFrame(0);
          setAnimation({ blob, frames: null, fallback: true });
          return;
        }
        setDecoded(null);
        setError(
          blob.type === "image/ktx2"
            ? "textureViewerKtx2Unavailable"
            : "textureViewerUnavailable",
        );
      });
    return () => controller.abort();
  }, [blob, level, frame, animationReady, animationFrames]);

  useEffect(() => {
    if (!playing || !frameReady || !decoded || frameCount < 2) return;
    const timer = setTimeout(
      () => setFrame((index) => (index + 1) % frameCount),
      decoded.duration,
    );
    return () => clearTimeout(timer);
  }, [playing, frameReady, decoded, frameCount]);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!texture || !element || materialActive) return;
    element.width = texture.width;
    element.height = texture.height;
    element
      .getContext("2d")
      ?.putImageData(
        new ImageData(
          projectTexture(texture, channel, exposure),
          texture.width,
          texture.height,
        ),
        0,
        0,
      );
    return () => {
      element.width = 0;
      element.height = 0;
    };
  }, [texture, channel, exposure, materialActive]);

  return (
    <section
      aria-label={msg("textureInspectorRegion")}
      className="space-y-2 rounded border border-border p-2"
    >
      {onClose && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-xs" title={name}>
            {name}
          </span>
          <Button size="sm" variant="ghost" onClick={onClose}>
            {msg("cancelBatch")}
          </Button>
        </div>
      )}
      {materialAvailable && (
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="filter"
            className="h-6 px-2 text-[11px]"
            aria-pressed={materialActive}
            disabled={saving}
            onClick={() => setMaterialOpen((open) => !open)}
          >
            {msg("materialPreviewTitle")}
          </Button>
        </div>
      )}
      {!texture ? (
        <p role="status" className="text-xs text-muted">
          {msg(error || "previewLoading")}
        </p>
      ) : materialActive ? (
        <Suspense fallback={<p role="status">{msg("previewLoading")}</p>}>
          <MaterialPreview
            texture={texture}
            textureUsage={textureUsage}
            textureRole={textureRole}
            semantic={semantic}
            exposure={exposure}
            beforeRender={beforeMaterialRender}
          />
          {texture.encoding === "hdr" && (
            <label className="flex items-center gap-1 text-xs">
              {msg("textureViewerExposure")}
              <input
                type="range"
                min={-5}
                max={5}
                step={0.5}
                value={exposure}
                onChange={(event) =>
                  setExposure(Number(event.currentTarget.value))
                }
              />
              {exposure} EV
            </label>
          )}
        </Suspense>
      ) : (
        <>
          <div className="max-h-80 overflow-auto rounded asset-preview-background">
            <canvas
              ref={canvas}
              aria-label={msg("textureViewerRepresentation")}
              className={
                zoom === 0
                  ? "mx-auto block h-auto max-w-full"
                  : "mx-auto block max-w-none"
              }
              style={
                zoom === 0
                  ? undefined
                  : {
                      width: texture.width * zoom,
                      height: texture.height * zoom,
                    }
              }
            />
          </div>
          {frameCount > 1 && (
            <div className="flex items-center gap-2 text-xs">
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 shrink-0"
                aria-label={msg(playing ? "animationPause" : "animationPlay")}
                onClick={() => setPlaying((value) => !value)}
              >
                {playing ? (
                  <Pause size={14} aria-hidden="true" />
                ) : (
                  <Play size={14} aria-hidden="true" />
                )}
              </Button>
              <input
                type="range"
                min={0}
                max={frameCount - 1}
                step={1}
                value={frame}
                aria-label={msg("animationFrame")}
                aria-valuetext={`${frame + 1}/${frameCount}`}
                className="min-w-0 flex-1 accent-[#1186ce]"
                onPointerDown={() => setPlaying(false)}
                onChange={(event) => {
                  setPlaying(false);
                  setFrame(Number(event.currentTarget.value));
                }}
              />
              <span className="shrink-0 tabular-nums">
                {frame + 1}/{frameCount}
              </span>
            </div>
          )}
          {animation?.blob === blob && animation.fallback && (
            <p role="status" className="text-xs text-muted">
              {msg("animationFrameUnavailable")}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="tabular-nums">
              {texture.sourceSize &&
              (texture.sourceSize.width !== texture.width ||
                texture.sourceSize.height !== texture.height)
                ? `${texture.sourceSize.width} × ${texture.sourceSize.height} → ${texture.width} × ${texture.height}`
                : `${texture.width} × ${texture.height}`}
            </span>
            <select
              aria-label={msg("textureViewerChannel")}
              value={channel}
              className="rounded border border-border bg-background p-1"
              onChange={(event) =>
                setChannel(event.currentTarget.value as TextureChannel)
              }
            >
              {channels.map((item) => (
                <option key={item} value={item}>
                  {msg(`textureChannel_${item}`)}
                </option>
              ))}
            </select>
            <select
              aria-label={msg("textureViewerZoom")}
              value={zoom}
              className="rounded border border-border bg-background p-1"
              onChange={(event) => setZoom(Number(event.currentTarget.value))}
            >
              <option value={0}>{msg("modelViewerFit")}</option>
              {[0.5, 1, 2, 4].map((scale) => (
                <option key={scale} value={scale}>
                  {scale * 100}%
                </option>
              ))}
            </select>
            {texture.levels > 1 && (
              <select
                aria-label={msg("textureLevels")}
                value={level}
                className="rounded border border-border bg-background p-1"
                onChange={(event) =>
                  setLevel(Number(event.currentTarget.value))
                }
              >
                {Array.from(
                  { length: texture.levels },
                  (_, index) => index,
                ).map((mip) => (
                  <option key={mip} value={mip}>
                    {msg("textureLevels")} {mip}
                  </option>
                ))}
              </select>
            )}
            {texture.encoding === "hdr" && (
              <label className="flex items-center gap-1">
                {msg("textureViewerExposure")}
                <input
                  type="range"
                  min={-5}
                  max={5}
                  step={0.5}
                  value={exposure}
                  onChange={(event) =>
                    setExposure(Number(event.currentTarget.value))
                  }
                />
                {exposure} EV
              </label>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ml-auto h-6 px-1.5 text-[11px]"
              disabled={saving || !frameReady}
              aria-label={msg("textureDownloadSnapshot")}
              tooltip={msg("textureDownloadSnapshot")}
              onClick={() => void downloadSnapshot()}
            >
              {saving ? (
                <LoaderCircle
                  size={13}
                  className="animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Download size={13} aria-hidden="true" />
              )}
              PNG
            </Button>
          </div>
          {saveError && (
            <p role="status" className="text-xs text-muted">
              {msg("detailActionFailed")}
            </p>
          )}
        </>
      )}
    </section>
  );
}
