import { useEffect, useRef, useState } from "react";
import {
  createMaterialPreview,
  defaultMaterialMode,
  MATERIAL_MODES,
  type MaterialMode,
} from "../../lib/rendering/material-preview";
import type { TexturePixels } from "../../lib/rendering/texture-view";
import type { Asset } from "../../types/asset";

const msg = (key: string) => chrome.i18n.getMessage(key);

export default function MaterialPreview({
  texture,
  textureUsage,
  textureRole,
  exposure = 0,
  beforeRender,
}: {
  texture: TexturePixels;
  textureUsage?: Asset["textureUsage"];
  textureRole?: Asset["textureRole"];
  exposure?: number;
  beforeRender?: (() => Promise<void>) | undefined;
}) {
  const host = useRef<HTMLElement>(null);
  const viewer = useRef<ReturnType<typeof createMaterialPreview> | null>(null);
  const [mode, setMode] = useState(() =>
    defaultMaterialMode(textureUsage, textureRole),
  );
  const currentMode = useRef(mode);
  const currentExposure = useRef(exposure);
  currentExposure.current = exposure;
  const isHdr = texture.encoding === "hdr";
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    setStatus("loading");
    void (async () => {
      try {
        await beforeRender?.();
        controller.signal.throwIfAborted();
        viewer.current = createMaterialPreview(
          element,
          texture,
          currentMode.current,
          controller.signal,
          () => {
            viewer.current = null;
            setStatus("error");
          },
          currentExposure.current,
        );
        setStatus("ready");
      } catch {
        if (!controller.signal.aborted) setStatus("error");
      }
    })();
    return () => {
      controller.abort();
      viewer.current = null;
    };
  }, [texture, beforeRender]);

  useEffect(() => {
    viewer.current?.setExposure(exposure);
  }, [exposure]);

  function changeMode(next: MaterialMode) {
    if (!viewer.current) return;
    try {
      viewer.current.setMode(next);
      currentMode.current = next;
      setMode(next);
    } catch {
      viewer.current.dispose();
      viewer.current = null;
      setStatus("error");
    }
  }

  return (
    <div className="space-y-2">
      <div className="relative mx-auto aspect-square w-full max-w-64 overflow-hidden rounded asset-preview-background">
        <section
          ref={host}
          className="absolute inset-0"
          aria-label={msg("materialPreviewTitle")}
          data-material-preview=""
        />
        {status !== "ready" && (
          <p
            role="status"
            className="absolute inset-x-2 top-2 rounded bg-background p-2 text-xs"
          >
            {msg(
              status === "error"
                ? "materialPreviewUnavailable"
                : "previewLoading",
            )}
          </p>
        )}
      </div>
      {!isHdr && (
        <label className="flex items-center gap-2 text-xs">
          {msg("materialPreviewMode")}
          <select
            value={mode}
            disabled={status !== "ready"}
            className="min-w-0 flex-1 rounded border border-border bg-background p-1"
            onChange={(event) =>
              changeMode(event.currentTarget.value as MaterialMode)
            }
          >
            {MATERIAL_MODES.map((item) => (
              <option key={item} value={item}>
                {msg(`materialMode_${item}`)}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="text-[11px] text-muted">{msg("materialPreviewHint")}</p>
    </div>
  );
}
