import type {
  DerivedVideoFrame,
  FrameExportFormat,
  StoryboardConfig,
} from "../../../types/video";

const FORMAT_MIME: Record<FrameExportFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export interface ExtractedFrameResult {
  blob: Blob;
  metadata: DerivedVideoFrame;
}

export function formatStoryboardTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Extracts the current frame from an HTMLVideoElement at original video dimensions
 * (or optional downscale) without bypassing cross-origin canvas tainting.
 */
export async function extractCurrentVideoFrame(
  video: HTMLVideoElement,
  options: {
    sourceVideoId: string;
    format?: FrameExportFormat;
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
  },
): Promise<ExtractedFrameResult> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || vw > 16384 || vh > 16384 || vw * vh > 40_000_000) {
    throw new Error("video_frame_unavailable");
  }

  let width = vw;
  let height = vh;
  if (options.maxWidth || options.maxHeight) {
    const scale = Math.min(
      1,
      options.maxWidth ? options.maxWidth / vw : 1,
      options.maxHeight ? options.maxHeight / vh : 1,
    );
    width = Math.max(1, Math.round(vw * scale));
    height = Math.max(1, Math.round(vh * scale));
  }

  const format = options.format ?? "png";
  const quality = options.quality ?? 0.92;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_context_unavailable");

  ctx.drawImage(video, 0, 0, width, height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob(
        (result) => {
          if (result) resolve(result);
          else reject(new Error("frame_encode_failed"));
        },
        FORMAT_MIME[format],
        format === "png" ? undefined : quality,
      );
    } catch {
      reject(new Error("frame_origin_tainted"));
    }
  });

  return {
    blob,
    metadata: {
      sourceVideoId: options.sourceVideoId,
      timestamp: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      width,
      height,
      format,
      derived: true,
    },
  };
}

/**
 * Copies a PNG frame Blob to the user's clipboard.
 */
export async function copyFrameBlobToClipboard(blob: Blob): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    throw new Error("clipboard_image_unavailable");
  }
  const pngBlob =
    blob.type === "image/png" ? blob : new Blob([blob], { type: "image/png" });
  await navigator.clipboard.write([
    new ClipboardItem({ "image/png": pngBlob }),
  ]);
}

export const DEFAULT_STORYBOARD_CONFIG: StoryboardConfig = {
  frameCount: 9,
  columns: 3,
  tileWidth: 320,
  tileHeight: 180,
  format: "jpeg",
  quality: 0.88,
  includeTimestamps: true,
};

/**
 * Generates an explicit user-requested storyboard contact sheet from a video element.
 * Restores the video's original timestamp when finished.
 */
export async function generateVideoStoryboard(
  video: HTMLVideoElement,
  config: Partial<StoryboardConfig> = {},
  signal?: AbortSignal,
): Promise<{
  blob: Blob;
  width: number;
  height: number;
  timestamps: number[];
}> {
  const cfg: StoryboardConfig = {
    ...DEFAULT_STORYBOARD_CONFIG,
    ...config,
    frameCount: Math.max(1, Math.min(36, config.frameCount ?? 9)),
    columns: Math.max(1, Math.min(6, config.columns ?? 3)),
  };

  const duration = video.duration;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!Number.isFinite(duration) || duration <= 0 || !vw || !vh) {
    throw new Error("storyboard_video_not_ready");
  }

  const rows = Math.ceil(cfg.frameCount / cfg.columns);
  const aspect = vw / vh;
  const tileW = cfg.tileWidth;
  const tileH = Math.max(60, Math.round(tileW / aspect));
  const gap = 4;
  const sheetW = cfg.columns * tileW + (cfg.columns + 1) * gap;
  const sheetH = rows * tileH + (rows + 1) * gap;

  const canvas = document.createElement("canvas");
  canvas.width = sheetW;
  canvas.height = sheetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_context_unavailable");

  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, sheetW, sheetH);

  const originalTime = video.currentTime;
  const wasPaused = video.paused;
  video.pause();

  const timestamps: number[] = [];
  const step = duration / (cfg.frameCount + 1);

  try {
    for (let i = 0; i < cfg.frameCount; i++) {
      signal?.throwIfAborted();
      const ts = Number(Math.min(duration - 0.05, step * (i + 1)).toFixed(2));
      timestamps.push(ts);

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("storyboard_seek_timeout"));
        }, 5000);
        const onSeeked = () => {
          cleanup();
          resolve();
        };
        const onError = () => {
          cleanup();
          reject(new Error("storyboard_seek_error"));
        };
        const onAbort = () => {
          cleanup();
          reject(new Error("aborted"));
        };
        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener("seeked", onSeeked);
          video.removeEventListener("error", onError);
          signal?.removeEventListener("abort", onAbort);
        };
        video.addEventListener("seeked", onSeeked, { once: true });
        video.addEventListener("error", onError, { once: true });
        signal?.addEventListener("abort", onAbort, { once: true });
        video.currentTime = ts;
      });

      const col = i % cfg.columns;
      const row = Math.floor(i / cfg.columns);
      const x = gap + col * (tileW + gap);
      const y = gap + row * (tileH + gap);
      ctx.drawImage(video, x, y, tileW, tileH);

      if (cfg.includeTimestamps) {
        const label = formatStoryboardTimestamp(ts);
        ctx.font = "600 12px monospace";
        const metrics = ctx.measureText(label);
        const padX = 5;
        const boxW = metrics.width + padX * 2;
        const boxH = 18;
        ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
        ctx.fillRect(x + 6, y + tileH - boxH - 6, boxW, boxH);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(label, x + 6 + padX, y + tileH - 10);
      }
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob(
          (result) => {
            if (result) resolve(result);
            else reject(new Error("storyboard_encode_failed"));
          },
          FORMAT_MIME[cfg.format],
          cfg.format === "png" ? undefined : cfg.quality,
        );
      } catch {
        reject(new Error("storyboard_origin_tainted"));
      }
    });

    return { blob, width: sheetW, height: sheetH, timestamps };
  } finally {
    try {
      video.currentTime = originalTime;
      if (!wasPaused) void video.play().catch(() => {});
    } catch {
      // ignore restore errors
    }
  }
}
