import { DEFAULT_VIDEO_BUDGET } from "../security/media-policy";

export interface ThumbnailEntry {
  key: string;
  blob: Blob;
  objectUrl: string;
  width: number;
  height: number;
  timestamp: number;
  bytes: number;
}

/**
 * Bounded LRU Blob-backed thumbnail cache.
 * Never stores large base64 strings in chrome.storage and always revokes
 * Object URLs upon eviction or disposal.
 */
export class VideoThumbnailCache {
  private readonly entries = new Map<string, ThumbnailEntry>();
  private totalBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes = DEFAULT_VIDEO_BUDGET.maxThumbnailCacheBytes) {
    this.maxBytes = maxBytes;
  }

  get(key: string): ThumbnailEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(
    key: string,
    blob: Blob,
    width: number,
    height: number,
    timestamp: number,
  ): ThumbnailEntry {
    this.delete(key);
    const bytes = blob.size;
    while (this.totalBytes + bytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
    const entry: ThumbnailEntry = {
      key,
      blob,
      objectUrl: URL.createObjectURL(blob),
      width,
      height,
      timestamp,
      bytes,
    };
    this.entries.set(key, entry);
    this.totalBytes += bytes;
    return entry;
  }

  delete(key: string): void {
    const existing = this.entries.get(key);
    if (!existing) return;
    URL.revokeObjectURL(existing.objectUrl);
    this.totalBytes -= existing.bytes;
    this.entries.delete(key);
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      URL.revokeObjectURL(entry.objectUrl);
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  get count(): number {
    return this.entries.size;
  }
}

/**
 * Computes average luminance and variance to avoid picking completely black
 * or visually blank frames at timestamp 0.
 */
export function isVisuallyEmptyFrame(imageData: ImageData): boolean {
  const data = imageData.data;
  const totalPixels = data.length / 4;
  if (totalPixels === 0) return true;
  const step = Math.max(1, Math.floor(totalPixels / 256));
  let sum = 0;
  let sumSq = 0;
  let samples = 0;
  for (let i = 0; i < totalPixels; i += step) {
    const idx = i * 4;
    const r = data[idx] ?? 0;
    const g = data[idx + 1] ?? 0;
    const b = data[idx + 2] ?? 0;
    const a = data[idx + 3] ?? 255;
    if (a < 16) continue;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sum += luma;
    sumSq += luma * luma;
    samples++;
  }
  if (samples === 0) return true;
  const mean = sum / samples;
  const variance = sumSq / samples - mean * mean;
  // Pure black/near-black or completely flat solid color frame
  return mean < 12 || variance < 18;
}

/**
 * Computes candidate seek timestamps for representative thumbnail extraction
 * (avoiding always selecting timestamp 0).
 */
export function selectThumbnailTimestamps(duration: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  if (duration < 1) return [duration * 0.25];
  const fractions = [0.1, 0.25, 0.5];
  return fractions.map((f) =>
    Number(Math.min(duration - 0.1, Math.max(0.1, duration * f)).toFixed(2)),
  );
}

/**
 * Extracts a representative non-black thumbnail Blob from an authorized video URL
 * or HTMLVideoElement, respecting aspect ratio and cross-origin canvas tainting.
 */
export async function extractRepresentativeThumbnail(
  src: string,
  options?: {
    maxWidth?: number;
    maxHeight?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{
  blob: Blob;
  width: number;
  height: number;
  timestamp: number;
} | null> {
  if (typeof document === "undefined") return null;
  const maxWidth = options?.maxWidth ?? 320;
  const maxHeight = options?.maxHeight ?? 180;
  const timeoutMs = options?.timeoutMs ?? 8000;

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.crossOrigin = "anonymous";

  const waitEvent = (eventName: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timeout_${eventName}`));
      }, timeoutMs);
      const onEvent = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("video_error"));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("aborted"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener(eventName, onEvent);
        video.removeEventListener("error", onError);
        video.removeEventListener("encrypted", onError);
        options?.signal?.removeEventListener("abort", onAbort);
      };
      video.addEventListener(eventName, onEvent, { once: true });
      video.addEventListener("error", onError, { once: true });
      video.addEventListener("encrypted", onError, { once: true });
      options?.signal?.addEventListener("abort", onAbort, { once: true });
    });

  try {
    const metaPromise = waitEvent("loadedmetadata");
    video.src = src;
    await metaPromise;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || vw > 16384 || vh > 16384 || vw * vh > 40_000_000) {
      return null;
    }

    const scale = Math.min(1, maxWidth / vw, maxHeight / vh);
    const width = Math.max(1, Math.round(vw * scale));
    const height = Math.max(1, Math.round(vh * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;

    const timestamps = selectThumbnailTimestamps(video.duration);
    let chosenTimestamp = timestamps[0] ?? 0;
    let drewAny = false;

    for (const ts of timestamps) {
      options?.signal?.throwIfAborted();
      const seekPromise = waitEvent("seeked");
      video.currentTime = ts;
      await seekPromise;
      ctx.drawImage(video, 0, 0, width, height);
      drewAny = true;
      chosenTimestamp = ts;

      try {
        const data = ctx.getImageData(0, 0, width, height);
        if (!isVisuallyEmptyFrame(data)) {
          break;
        }
      } catch {
        // Cross-origin canvas tainting: do not bypass, bail out cleanly.
        return null;
      }
    }

    if (!drewAny) return null;

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/png"),
    );
    if (!blob) return null;
    return { blob, width, height, timestamp: chosenTimestamp };
  } catch {
    return null;
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
}
