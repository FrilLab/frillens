import { Image as ImageIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  assetTrust,
  hasPreviewEvidence,
  hasStreamValidatedRaster,
  withinAutomaticPreviewLimit,
} from "../../lib/assets/asset-trust";
import {
  isWithinRasterBounds,
  parseRasterDimensions,
} from "../../lib/assets/dimensions";
import { isKnownLargeRaster } from "../../lib/assets/large-raster";
import { imageFormat } from "../../lib/assets/local";
import { selectAcquisitionStrategy } from "../../lib/assets/processing-policy";
import { canReadAsset } from "../../lib/assets/resource";
import { inspectSvgSprite } from "../../lib/assets/svg/resolver";
import {
  SVG_BUDGETS,
  SvgStageError,
  type SvgStatus,
} from "../../lib/assets/svg/types";
import {
  decodeRasterPreview,
  encodeCanvasPreview,
} from "../../lib/runtime/native-preview";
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
    void job()
      .catch(() => {})
      .finally(() => {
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
  signal: AbortSignal,
  onDimensions?: (width: number, height: number) => void,
): Promise<Blob> {
  signal.throwIfAborted();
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
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const image = new Image();
  try {
    await decodeRasterPreview(
      () => {
        image.src = url;
        return image.decode();
      },
      signal,
      8000,
    );
    signal.throwIfAborted();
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
    return await encodeCanvasPreview(
      () =>
        new Promise<Blob>((resolve, reject) => {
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
        }),
      signal,
      5000,
    );
  } catch (error) {
    if (error instanceof SvgStageError) throw error;
    throw new SvgStageError(
      "renderingFailed",
      "thumbnail_generation",
      "rendering_failed",
      "browser_image_decode_failed",
    );
  } finally {
    image.removeAttribute("src");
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

type DecodedReporter = (
  asset: Asset,
  blob: Blob,
  width: number,
  height: number,
) => Promise<void>;

type DimensionsReporter = (id: number, width: number, height: number) => void;

export function AssetThumbnail({
  asset,
  read,
  onDimensions,
  onDecoded,
  fallbackSource,
}: {
  asset: Asset;
  read: (asset: Asset) => Promise<Blob | null>;
  onDimensions?: DimensionsReporter | undefined;
  onDecoded?: DecodedReporter | undefined;
  fallbackSource?: string | null | undefined;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState("");
  const [failedFallback, setFailedFallback] = useState<string | null>(null);
  const readable = canReadAsset(asset);
  const withinLimit = withinAutomaticPreviewLimit(asset);
  const streamEligible =
    selectAcquisitionStrategy(asset) === "stream" &&
    asset.category !== "video" &&
    asset.category !== "audio";
  const automatic =
    readable &&
    !hasStreamValidatedRaster(asset) &&
    (withinLimit || streamEligible) &&
    hasPreviewEvidence(asset) &&
    assetTrust(asset) !== "unsafe";
  const id = asset.id;
  const revision = asset.revision;
  const latest = useRef(asset);
  latest.current = asset;

  useEffect(() => {
    setSrc("");
    setFailed("");
    if (!automatic || !ref.current) return;
    let cancelled = false;
    const controller = new AbortController();
    let url = "";
    let cancelQueued: (() => void) | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      cancelQueued = enqueue(async () => {
        if (
          cancelled ||
          latest.current.id !== id ||
          latest.current.revision !== revision
        )
          return;
        try {
          const blob = await read(latest.current);
          if (!blob || cancelled || latest.current.revision !== revision)
            return;
          const sprite =
            blob.type === "image/svg+xml"
              ? inspectSvgSprite(await blob.text())
              : null;
          const grid = sprite?.preview(12, 6);
          let decoded: { width: number; height: number } | undefined;
          const small = grid
            ? new Blob([grid.source], { type: "image/svg+xml" })
            : await thumbnail(blob, controller.signal, (width, height) => {
                if (!sprite) decoded = { width, height };
              });
          if (cancelled) return;
          if (decoded) {
            const { width, height } = decoded;
            onDimensions?.(id, width, height);
            await onDecoded?.(latest.current, blob, width, height).catch(
              () => {},
            );
          }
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
      controller.abort();
      observer.disconnect();
      cancelQueued?.();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, revision, automatic, read, onDimensions, onDecoded]);

  const assetStatusKey =
    asset.status && asset.status !== "ready" && asset.status !== "loading"
      ? statusMessageKey(asset.status)
      : "statusSourceUnavailable";
  const status =
    asset.status && asset.status !== "ready" && asset.status !== "loading"
      ? assetStatusKey
      : asset.declaredImage && !automatic
        ? "imageCandidatePending"
        : !withinLimit
          ? "statusSizeLimitExceeded"
          : !automatic
            ? assetStatusKey
            : failed || "previewLoading";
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
      ) : !asset.declaredImage &&
        (failed || hasStreamValidatedRaster(asset)) &&
        fallbackSource &&
        failedFallback !== fallbackSource ? (
        <img
          src={fallbackSource}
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
              setFailedFallback(fallbackSource);
            } else {
              onDimensions?.(asset.id, naturalWidth, naturalHeight);
            }
          }}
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

/** Verify once in the bounded thumbnail queue before rendering cached bytes.
 * Keep native fallback only for unavailable acquisition, not unsafe content.
 */
export function QuickAssetThumbnail({
  asset,
  read,
  source,
  onDimensions,
  onDecoded,
  verifyPreview,
}: {
  asset: Asset;
  read: (asset: Asset) => Promise<Blob>;
  source: string | null;
  onDimensions?: DimensionsReporter | undefined;
  onDecoded?: DecodedReporter | undefined;
  verifyPreview: (asset: Asset) => Promise<Asset | undefined>;
}) {
  const prepare = useCallback(
    async (item: Asset) => {
      const current = await verifyPreview(item);
      // A pending candidate may only acquire bytes through the verification
      // path. Never fall through to an unrestricted retry or native fetch.
      if (item.declaredImage && (!current || current.declaredImage))
        return null;
      if (current && hasStreamValidatedRaster(current)) return null;
      if (current && assetTrust(current) === "unsafe") return null;
      if (isKnownLargeRaster(current ?? item)) return null;
      return read(item);
    },
    [read, verifyPreview],
  );
  return (
    <AssetThumbnail
      asset={asset}
      read={prepare}
      onDimensions={onDimensions}
      onDecoded={onDecoded}
      fallbackSource={
        (asset.status === "source_unavailable" ||
          hasStreamValidatedRaster(asset)) &&
        assetTrust(asset) !== "unsafe"
          ? source
          : null
      }
    />
  );
}
