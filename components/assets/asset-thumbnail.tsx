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
import {
  canPlayMotionThumbnail,
  inspectSvgMotion,
  MOTION_THUMBNAIL_LIMITS,
  type MotionThumbnail,
  motionThumbnailBudget,
  prepareGifMotion,
} from "../../lib/assets/motion-thumbnail";
import { selectAcquisitionStrategy } from "../../lib/assets/processing-policy";
import type { IsolatedRasterPreview } from "../../lib/assets/raster-preview-policy";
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

// At most two full-size reads/decodes at once. Static posters are retained;
// only admitted GIF and SVG sources can enter the playback budget.
const pending: (() => Promise<void>)[] = [];
const motionPending: (() => Promise<void>)[] = [];
let motionRunning = false;

// Full GIF frame validation must never occupy either static thumbnail slot.
function pumpMotion() {
  if (motionRunning) return;
  const job = motionPending.shift();
  if (!job) return;
  motionRunning = true;
  void job()
    .catch(() => {})
    .finally(() => {
      motionRunning = false;
      pumpMotion();
    });
}

function enqueueMotion(job: () => Promise<void>) {
  motionPending.push(job);
  pumpMotion();
  return () => {
    const index = motionPending.indexOf(job);
    if (index >= 0) motionPending.splice(index, 1);
  };
}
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
  rasterizeSvg = false,
  onBlank?: (blank: boolean) => void,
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
    if (blob.type === "image/svg+xml" && !rasterizeSvg) return blob;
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
    if (onBlank) {
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let blank = true;
      for (let index = 3; index < data.length; index += 4) {
        if (data[index]) {
          blank = false;
          break;
        }
      }
      onBlank(blank);
    }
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
  paused = false,
}: {
  asset: Asset;
  paused?: boolean | undefined;
  read: (
    asset: Asset,
    signal: AbortSignal,
  ) => Promise<IsolatedRasterPreview | null>;
  onDimensions?: DimensionsReporter | undefined;
  onDecoded?: DecodedReporter | undefined;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [src, setSrc] = useState("");
  const [failed, setFailed] = useState("");
  const [motion, setMotion] = useState<MotionThumbnail | null>(null);
  const [motionSrc, setMotionSrc] = useState("");
  const [motionFailed, setMotionFailed] = useState(false);
  const [visible, setVisible] = useState(false);
  const [pageVisible, setPageVisible] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(true);
  const readable = canReadAsset(asset);
  const withinLimit = withinAutomaticPreviewLimit(asset);
  const streamEligible =
    selectAcquisitionStrategy(asset) === "stream" &&
    asset.category !== "video" &&
    asset.category !== "audio";
  const automatic =
    readable &&
    (withinLimit || streamEligible) &&
    hasPreviewEvidence(asset) &&
    assetTrust(asset) !== "unsafe";
  const id = asset.id;
  const revision = asset.revision;
  const latest = useRef(asset);
  latest.current = asset;

  useEffect(() => {
    const node = ref.current;
    if (!node || !motion) return;
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(Boolean(entry?.isIntersecting && entry.intersectionRatio > 0));
    });
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const visibility = () => setPageVisible(!document.hidden);
    const preference = () => setReduceMotion(media.matches);
    visibility();
    preference();
    observer.observe(node);
    document.addEventListener("visibilitychange", visibility);
    media.addEventListener("change", preference);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      media.removeEventListener("change", preference);
    };
  }, [motion]);

  const playing =
    !!motion &&
    !motionFailed &&
    !paused &&
    visible &&
    pageVisible &&
    !reduceMotion &&
    automatic &&
    canPlayMotionThumbnail(asset);
  useEffect(() => {
    setMotionSrc("");
    if (!playing || !motion) return;
    let url = "";
    const stop = motionThumbnailBudget.play(motion.framePixels, () => {
      url = URL.createObjectURL(motion.blob);
      setMotionSrc(url);
    });
    return () => {
      if (url) URL.revokeObjectURL(url);
      stop();
    };
  }, [playing, motion]);

  useEffect(() => {
    setSrc("");
    setFailed("");
    setMotion(null);
    setMotionFailed(false);
    if (!automatic || !ref.current) return;
    let cancelled = false;
    const controller = new AbortController();
    let url = "";
    let releaseMotion: (() => void) | undefined;
    let cancelQueued: (() => void) | undefined;
    let cancelMotionQueued: (() => void) | undefined;
    const motionController = new AbortController();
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
          const blob = await read(latest.current, controller.signal);
          if (!blob || cancelled || latest.current.revision !== revision)
            return;
          if (!(blob instanceof Blob)) {
            // Do not report reduced dimensions or a derived PNG as source data.
            onDimensions?.(id, blob.sourceWidth, blob.sourceHeight);
            url = URL.createObjectURL(blob.blob);
            setSrc(url);
            return;
          }
          const svgSource =
            blob.type === "image/svg+xml" ? await blob.text() : null;
          const sprite =
            svgSource === null ? null : inspectSvgSprite(svgSource);
          const grid = sprite?.preview(12, 6);
          const svgMotion =
            svgSource !== null && !sprite ? inspectSvgMotion(svgSource) : null;
          let decoded: { width: number; height: number } | undefined;
          let blank = false;
          const report = (width: number, height: number) => {
            if (!sprite) decoded = { width, height };
          };
          let small = grid
            ? new Blob([grid.source], { type: "image/svg+xml" })
            : await thumbnail(
                svgMotion?.poster ?? blob,
                controller.signal,
                report,
                Boolean(svgMotion?.animated || svgMotion?.hiddenStroke),
                svgMotion?.hiddenStroke
                  ? (value) => {
                      blank = value;
                    }
                  : undefined,
              );
          if (blank && svgMotion?.hiddenStroke) {
            let recoveredBlank = true;
            const recovered = await thumbnail(
              svgMotion.hiddenStroke,
              controller.signal,
              undefined,
              true,
              (value) => {
                recoveredBlank = value;
              },
            );
            if (!recoveredBlank) small = recovered;
          }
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
          // Optional motion must never change the asset trust or original export.
          if (
            latest.current.semantic?.isTexture ||
            latest.current.textureUsage?.length
          )
            return;
          const dimensions = decoded as
            | { width: number; height: number }
            | undefined;
          if (blob.type === "image/gif") {
            if (blob.size > MOTION_THUMBNAIL_LIMITS.gifBytes) return;
            releaseMotion =
              motionThumbnailBudget.retain(blob.size) ?? undefined;
            if (!releaseMotion) return;
            cancelMotionQueued = enqueueMotion(async () => {
              let retained = false;
              try {
                if (cancelled) return;
                const candidate = await prepareGifMotion(
                  blob,
                  motionController.signal,
                );
                if (
                  cancelled ||
                  !candidate ||
                  latest.current.revision !== revision
                )
                  return;
                retained = true;
                setMotion(candidate);
              } finally {
                if (!retained) {
                  releaseMotion?.();
                  releaseMotion = undefined;
                }
              }
            });
          } else if (
            svgMotion?.playable &&
            dimensions &&
            dimensions.width * dimensions.height <= 1_000_000 &&
            latest.current.revision === revision
          ) {
            releaseMotion =
              motionThumbnailBudget.retain(blob.size) ?? undefined;
            if (releaseMotion)
              setMotion({
                blob,
                framePixels: dimensions.width * dimensions.height,
              });
          }
        } catch (error) {
          if (!cancelled && !url) setFailed(previewErrorKey(error));
        } finally {
          controller.abort();
        }
      });
    });
    observer.observe(ref.current);
    return () => {
      cancelled = true;
      controller.abort();
      observer.disconnect();
      cancelQueued?.();
      motionController.abort();
      cancelMotionQueued?.();
      if (url) URL.revokeObjectURL(url);
      releaseMotion?.();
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
          src={playing && motionSrc ? motionSrc : src}
          data-motion-thumbnail={
            playing && motionSrc ? asset.format : undefined
          }
          alt=""
          className="h-full w-full object-contain"
          onError={() => {
            if (playing && motionSrc) {
              setMotionFailed(true);
              return;
            }
            setSrc("");
            setFailed("statusRenderingFailed");
          }}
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
  readIsolatedPreview,
  onDimensions,
  onDecoded,
  verifyPreview,
  paused,
}: {
  asset: Asset;
  paused?: boolean | undefined;
  read: (asset: Asset) => Promise<Blob>;
  source: string | null;
  readIsolatedPreview?: (
    asset: Asset,
    signal: AbortSignal,
  ) => Promise<IsolatedRasterPreview>;
  onDimensions?: DimensionsReporter | undefined;
  onDecoded?: DecodedReporter | undefined;
  verifyPreview: (asset: Asset) => Promise<Asset | undefined>;
}) {
  const prepare = useCallback(
    async (item: Asset, signal: AbortSignal) => {
      const current = await verifyPreview(item);
      // A pending candidate may only acquire bytes through the verification
      // path. Never fall through to an unrestricted retry or native fetch.
      if (item.declaredImage && (!current || current.declaredImage))
        return null;
      const latest = current ?? item;
      if (assetTrust(latest) === "unsafe") return null;
      if (hasStreamValidatedRaster(latest) || isKnownLargeRaster(latest)) {
        if (!source || !readIsolatedPreview) return null;
        return readIsolatedPreview(latest, signal);
      }
      try {
        return await read(item);
      } catch (error) {
        if (!source || !readIsolatedPreview) throw error;
        // The session rechecks current trust and source before any fallback read.
        return readIsolatedPreview(latest, signal);
      }
    },
    [read, readIsolatedPreview, source, verifyPreview],
  );
  return (
    <AssetThumbnail
      asset={asset}
      paused={paused}
      read={prepare}
      onDimensions={onDimensions}
      onDecoded={onDecoded}
    />
  );
}
