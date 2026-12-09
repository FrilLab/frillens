import { parseRasterDimensions } from "../assets/dimensions";
import { MAX_MEDIA_BYTES } from "../assets/resource";
import { matchesRasterSignature } from "../assets/signatures";
import { decodeAnimationFrame } from "../runtime/native-preview";
import { withOperationTimeout } from "../runtime/session";

// The native decoder composites partial frames and applies disposal.
// Keep the total possible native frame cache bounded, even on small inputs.
export const MAX_ANIMATION_FRAMES = 240;
export const MAX_ANIMATION_FRAME_PIXELS = 16_000_000;

interface NativeAnimationDecoder {
  readonly tracks: {
    readonly ready: Promise<void>;
    readonly selectedTrack: {
      readonly frameCount: number;
      readonly animated: boolean;
    } | null;
  };
  readonly completed: Promise<void>;
  readonly closed: boolean;
  decode(options: {
    frameIndex: number;
    completeFramesOnly: boolean;
  }): Promise<{ image: VideoFrame; complete: boolean }>;
  reset(): void;
  close(): void;
}

export interface AnimationFrames {
  readonly count: number;
  read(
    index: number,
    signal: AbortSignal,
  ): Promise<{
    width: number;
    height: number;
    levels: 1;
    encoding: "srgb";
    pixels: Uint8ClampedArray<ArrayBuffer>;
    duration: number;
  }>;
  close(): void;
}

export function animationFrameBudget(
  width: number,
  height: number,
  count: number,
) {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    Number.isSafeInteger(count) &&
    width > 0 &&
    height > 0 &&
    width <= 4096 &&
    height <= 4096 &&
    width * height <= 2_000_000 &&
    count > 0 &&
    count <= MAX_ANIMATION_FRAMES &&
    width * height * count <= MAX_ANIMATION_FRAME_PIXELS
  );
}

export function animationFrameDelay(microseconds: number | null): number {
  if (!microseconds || !Number.isFinite(microseconds) || microseconds < 0)
    return 100;
  return Math.max(20, microseconds / 1000);
}

const animationFormats = {
  "image/gif": "gif",
  "image/png": "png",
  "image/apng": "png",
  "image/webp": "webp",
  "image/avif": "avif",
} as const;

export function isAnimationCandidate(
  type: string,
): type is keyof typeof animationFormats {
  return Object.hasOwn(animationFormats, type);
}

export async function openAnimationFrames(
  blob: Blob,
  signal: AbortSignal,
): Promise<{ frames: AnimationFrames | null; fallback: boolean }> {
  const unavailable = { frames: null, fallback: true };
  if (!isAnimationCandidate(blob.type))
    return { frames: null, fallback: false };
  if (blob.size <= 0) return unavailable;
  const format = animationFormats[blob.type];
  const type = format === "png" ? "image/png" : blob.type;
  signal.throwIfAborted();
  const prefix = new Uint8Array(
    await blob.slice(0, Math.min(blob.size, 256 * 1024)).arrayBuffer(),
  );
  signal.throwIfAborted();
  const dimensions = parseRasterDimensions(prefix, format);
  if (!matchesRasterSignature(prefix, format) || !dimensions)
    return unavailable;
  if (dimensions.animated === false) return { frames: null, fallback: false };
  if (
    dimensions.animated !== true ||
    !dimensions.frames ||
    !animationFrameBudget(
      dimensions.width,
      dimensions.height,
      dimensions.frames,
    )
  )
    return unavailable;
  if (blob.size > MAX_MEDIA_BYTES) return unavailable;
  const data = await blob.arrayBuffer();
  signal.throwIfAborted();

  const Decoder = (
    globalThis as unknown as {
      ImageDecoder?: {
        new (options: {
          data: ArrayBuffer;
          type: string;
          preferAnimation: boolean;
        }): NativeAnimationDecoder;
        isTypeSupported(type: string): Promise<boolean>;
      };
    }
  ).ImageDecoder;
  if (
    !Decoder ||
    !(await withOperationTimeout(Decoder.isTypeSupported(type), 5000, signal))
  )
    return unavailable;
  signal.throwIfAborted();
  const { width, height } = dimensions;
  const decoder = new Decoder({
    data,
    type,
    preferAnimation: true,
  });
  function close() {
    signal.removeEventListener("abort", close);
    if (!decoder.closed) decoder.close();
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    await withOperationTimeout(
      Promise.all([decoder.tracks.ready, decoder.completed]),
      10_000,
      signal,
    );
    signal.throwIfAborted();
    const track = decoder.tracks.selectedTrack;
    if (!track?.animated || track.frameCount !== dimensions.frames) {
      close();
      return unavailable;
    }
    const count = track.frameCount;
    const frames: AnimationFrames = {
      count,
      close,
      async read(index, frameSignal) {
        signal.throwIfAborted();
        frameSignal.throwIfAborted();
        if (!Number.isInteger(index) || index < 0 || index >= count)
          throw new RangeError("Animation frame index");
        function cancel() {
          if (!decoder.closed) decoder.reset();
        }
        frameSignal.addEventListener("abort", cancel, { once: true });
        try {
          const lifetime = AbortSignal.any([signal, frameSignal]);
          const { image, complete } = await decodeAnimationFrame(
            () =>
              decoder.decode({
                frameIndex: index,
                completeFramesOnly: true,
              }),
            lifetime,
            8000,
            (late) => late.image.close(),
          ).catch((error) => {
            cancel();
            throw error;
          });
          try {
            frameSignal.throwIfAborted();
            signal.throwIfAborted();
            if (
              !complete ||
              image.displayWidth !== width ||
              image.displayHeight !== height
            )
              throw new Error("Animation frame dimensions");
            const canvas = new OffscreenCanvas(width, height);
            const context = canvas.getContext("2d");
            if (!context) throw new Error("canvas unavailable");
            try {
              context.drawImage(image, 0, 0);
              return {
                width,
                height,
                levels: 1,
                encoding: "srgb",
                pixels: context.getImageData(0, 0, width, height).data,
                duration: animationFrameDelay(image.duration),
              };
            } finally {
              canvas.width = 0;
              canvas.height = 0;
            }
          } finally {
            image.close();
          }
        } finally {
          frameSignal.removeEventListener("abort", cancel);
        }
      },
    };
    return { frames, fallback: false };
  } catch {
    close();
    signal.throwIfAborted();
    return unavailable;
  }
}
