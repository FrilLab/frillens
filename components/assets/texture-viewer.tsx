import { useEffect, useRef, useState } from "react";
import {
  projectTexture,
  type TextureChannel,
  texturePixels,
} from "../../lib/rendering/texture-view";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);
const channels: TextureChannel[] = ["rgb", "red", "green", "blue", "alpha"];

export default function TextureViewer({
  blob,
  name,
  onClose,
}: {
  blob: Blob;
  name: string;
  onClose: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [level, setLevel] = useState(0);
  const [texture, setTexture] = useState<Awaited<
    ReturnType<typeof texturePixels>
  > | null>(null);
  const [channel, setChannel] = useState<TextureChannel>("rgb");
  const [exposure, setExposure] = useState(0);
  const [zoom, setZoom] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void texturePixels(blob, level, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setTexture(result);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setTexture(null);
        setError(
          blob.type === "image/ktx2"
            ? "textureViewerKtx2Unavailable"
            : "textureViewerUnavailable",
        );
      });
    return () => controller.abort();
  }, [blob, level]);

  useEffect(() => {
    const element = canvas.current;
    if (!texture || !element) return;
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
  }, [texture, channel, exposure]);

  return (
    <section
      aria-label={msg("textureViewerTitle")}
      className="space-y-2 rounded border border-border p-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-xs" title={name}>
          {name}
        </span>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {msg("cancelBatch")}
        </Button>
      </div>
      {!texture ? (
        <p role="status" className="text-xs text-muted">
          {msg(error || "previewLoading")}
        </p>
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
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span>
              {texture.width} × {texture.height}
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
          </div>
        </>
      )}
    </section>
  );
}
