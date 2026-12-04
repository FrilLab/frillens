import { Image as ImageIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { needsPreviewVerification } from "../../lib/assets/asset-trust";
import {
  isWithinRasterBounds,
  parseRasterDimensions,
} from "../../lib/assets/dimensions";
import { imageFormat } from "../../lib/assets/local";
import { canReadAsset } from "../../lib/assets/resource";
import { inspectSvgSprite } from "../../lib/assets/svg/resolver";
import {
  SVG_BUDGETS,
  SvgStageError,
  type SvgStatus,
} from "../../lib/assets/svg/types";
import type { Asset } from "../../types/asset";

// At most two full-size reads/decodes at once. Only a small, static
// raster thumbnail is retained; animated originals remain in detail/export.
const pending: (() => Promise<void>)[] = [];
let running = 0;

function pump() {
  while (running < 2 && pending.length) {
    const job = pending.shift();
    if (!job) break;
    running += 1;
    void job().finally(() => {
      running -= 1;
      pump();
    });
  }
}

function enqueue(job: () => Promise<void>) {
  pending.push(job);
  pump();
  return () => {
    const index = pending.indexOf(job);
    if (index >= 0) pending.splice(index, 1);
  };
}

async function thumbnail(
  blob: Blob,
  onDimensions?: (width: number, height: number) => void,
): Promise<Blob> {
  const fmt = imageFormat(blob.type);
  if (fmt && fmt !== "svg") {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const headerDims = parseRasterDimensions(bytes, fmt);
    if (headerDims && !isWithinRasterBounds(headerDims)) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "raster_dimensions_exceeded",
      );
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width * height > SVG_BUDGETS.maxDecodedPixels) {
      throw new SvgStageError(
        "renderingFailed",
        "thumbnail_generation",
        "rendering_failed",
        "invalid_decoded_dimensions",
      );
    }
    onDimensions?.(width, height);
    if (blob.type === "image/svg+xml") return blob;
    const ratio = Math.min(1, 180 / width, 120 / height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const context = canvas.getContext("2d");
    if (!context) {
      throw new SvgStageError(
        "renderingFailed",
        "thumbnail_generation",
        "rendering_failed",
        "missing_canvas_context",
      );
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => {
        if (value) resolve(value);
        else {
          reject(
            new SvgStageError(
              "renderingFailed",
              "thumbnail_generation",
              "rendering_failed",
              "thumbnail_encode_failed",
            ),
          );
        }
      }, "image/png");
    });
  } catch (error) {
    if (error instanceof SvgStageError) throw error;
    throw new SvgStageError(
      "renderingFailed",
      "thumbnail_generation",
      "rendering_failed",
      "browser_image_decode_failed",
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function statusMessageKey(status: SvgStatus): string {
  switch (status) {
    case "loading":
      return "previewLoading";
    case "ready":
      return "statusReady";
    case "source_unavailable":
      return "statusSourceUnavailable";
    case "invalid_svg":
      return "statusInvalidSvg";
    case "rendering_failed":
      return "statusRenderingFailed";
    case "export_restricted":
      return "statusExportRestricted";
    case "size_limit_exceeded":
      return "statusSizeLimitExceeded";
  }
}

export function previewErrorKey(error: unknown): string {
  if (error instanceof SvgStageError) {
    return statusMessageKey(error.diagnostic.status);
  }
  const reason = error instanceof Error ? error.message : "";
  if (reason === "oversize") return "statusSizeLimitExceeded";
  if (reason === "invalid_svg" || reason === "svgUnsupported") {
    return "statusInvalidSvg";
  }
  if (reason === "renderingFailed") return "statusRenderingFailed";
  if (reason === "exportRestricted") return "statusExportRestricted";
  if (reason === "unsupported") return "popupUnsupportedFormat";
  return "statusSourceUnavailable";
}

type DimensionsReporter = (id: number, width: number, height: number) => void;

export function AssetThumbnail({
  asset,
  read,
  onDimensions,
  fallbackSource,
}: {
  asset: Asset;
  read: (asset: Asset) => Promise<Blob>;
  onDimensions?: DimensionsReporter | undefined;
  fallbackSource?: string | null | undefined;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState("");
  const [failedFallback, setFailedFallback] = useState<string | null>(null);
  const readable = canReadAsset(asset);
  const id = asset.id;
  const latest = useRef(asset);
  latest.current = asset;

  useEffect(() => {
    setSrc("");
    setFailed("");
    if (!readable || !ref.current) return;
    let cancelled = false;
    let url = "";
    let cancelQueued: (() => void) | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      cancelQueued = enqueue(async () => {
        if (cancelled || latest.current.id !== id) return;
        try {
          const blob = await read(latest.current);
          if (cancelled) return;
          const sprite =
            blob.type === "image/svg+xml"
              ? inspectSvgSprite(await blob.text())
              : null;
          const grid = sprite?.preview(12, 6);
          const small = grid
            ? new Blob([grid.source], { type: "image/svg+xml" })
            : await thumbnail(blob, (width, height) => {
                if (!cancelled && !sprite) onDimensions?.(id, width, height);
              });
          if (cancelled) return;
          url = URL.createObjectURL(small);
          setSrc(url);
        } catch (error) {
          if (!cancelled) setFailed(previewErrorKey(error));
        }
      });
    });
    observer.observe(ref.current);
    return () => {
      cancelled = true;
      observer.disconnect();
      cancelQueued?.();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, readable, read, onDimensions]);

  const assetStatusKey =
    asset.status && asset.status !== "ready" && asset.status !== "loading"
      ? statusMessageKey(asset.status)
      : "statusSourceUnavailable";
  const status = !readable ? assetStatusKey : failed || "previewLoading";
  return (
    <span
      ref={ref}
      className="asset-preview-background flex aspect-[3/2] w-full shrink-0 items-center justify-center overflow-hidden rounded-sm"
    >
      {src ? (
        <img
          src={src}
          alt=""
          className="h-full w-full object-contain"
          onError={() => {
            setSrc("");
            setFailed("statusRenderingFailed");
          }}
        />
      ) : failed && fallbackSource && failedFallback !== fallbackSource ? (
        <img
          src={fallbackSource}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="h-full w-full object-contain"
          onError={() => setFailedFallback(fallbackSource)}
        />
      ) : (
        <span className="flex flex-col items-center gap-1 p-1 text-center text-[10px] text-muted">
          <ImageIcon size={18} aria-hidden="true" />
          {chrome.i18n.getMessage(status)}
        </span>
      )}
    </span>
  );
}

/** Native image-only preview; a failed URL falls back to validated bytes. */
export function QuickAssetThumbnail({
  asset,
  read,
  source,
  onDimensions,
  preferValidated = false,
  verifyPreview,
}: {
  asset: Asset;
  read: (asset: Asset) => Promise<Blob>;
  source: string | null;
  onDimensions?: DimensionsReporter | undefined;
  preferValidated?: boolean;
  verifyPreview?: (asset: Asset) => Promise<void>;
}) {
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const [loadedSource, setLoadedSource] = useState<string | null>(null);
  const nativeRef = useRef<HTMLSpanElement | null>(null);
  const latest = useRef(asset);
  latest.current = asset;
  const id = asset.id;
  const native = Boolean(source && failedSource !== source && !preferValidated);
  const needsVerification =
    canReadAsset(asset) && needsPreviewVerification(asset);

  useEffect(() => {
    // For an unknown-size native preview, wait for intrinsic dimensions before
    // replaying the URL for verification. The session may exclude a single pixel.
    if (
      !native ||
      (!asset.dimensions && loadedSource !== source) ||
      !needsVerification ||
      !verifyPreview ||
      !nativeRef.current
    )
      return;
    let cancelled = false;
    let cancelQueued: (() => void) | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      cancelQueued = enqueue(async () => {
        if (!cancelled && latest.current.id === id) {
          await verifyPreview(latest.current).catch(() => {});
        }
      });
    });
    observer.observe(nativeRef.current);
    return () => {
      cancelled = true;
      observer.disconnect();
      cancelQueued?.();
    };
  }, [
    id,
    native,
    asset.dimensions,
    loadedSource,
    source,
    needsVerification,
    verifyPreview,
  ]);

  if (!source || failedSource === source || preferValidated) {
    return (
      <AssetThumbnail
        asset={asset}
        read={read}
        onDimensions={onDimensions}
        fallbackSource={failedSource === source ? null : source}
      />
    );
  }
  return (
    <span
      ref={nativeRef}
      className="asset-preview-background flex aspect-[3/2] w-full shrink-0 items-center justify-center overflow-hidden rounded-sm"
    >
      <img
        src={source}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="h-full w-full object-contain"
        onLoad={(event) => {
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (
            !naturalWidth ||
            !naturalHeight ||
            naturalWidth * naturalHeight > SVG_BUDGETS.maxDecodedPixels
          ) {
            setFailedSource(source);
          } else {
            onDimensions?.(asset.id, naturalWidth, naturalHeight);
            setLoadedSource(source);
          }
        }}
        onError={() => setFailedSource(source)}
      />
    </span>
  );
}
