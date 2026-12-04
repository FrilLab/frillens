import { parseRasterDimensions } from "../assets/dimensions";
import { MAX_ASSET_BYTES } from "../assets/resource";
import { matchesRasterSignature } from "../assets/signatures";

// Chrome's native decoder composites GIF disposal and partial frames.
// Keep the total possible native frame cache bounded, even on small inputs.
export const MAX_GIF_FRAMES = 240;
export const MAX_GIF_FRAME_PIXELS = 16_000_000;

interface NativeGifDecoder {
  readonly tracks: {
    readonly ready: Promise<void>;
    readonly selectedTrack: { readonly frameCount: number } | null;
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

export interface GifFrames {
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

export function gifFrameBudget(width: number, height: number, count: number) {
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
    count <= MAX_GIF_FRAMES &&
    width * height * count <= MAX_GIF_FRAME_PIXELS
  );
}

export function gifFrameDelay(microseconds: number | null): number {
  if (!microseconds || !Number.isFinite(microseconds) || microseconds < 0)
    return 100;
  return Math.max(20, microseconds / 1000);
}

export async function openGifFrames(
  blob: Blob,
  signal: AbortSignal,
): Promise<GifFrames | null> {
  const Decoder = (
    globalThis as unknown as {
      ImageDecoder?: new (options: {
        data: ArrayBuffer;
        type: string;
        preferAnimation: boolean;
      }) => NativeGifDecoder;
    }
  ).ImageDecoder;
  if (!Decoder || blob.type !== "image/gif" || blob.size > MAX_ASSET_BYTES)
    return null;
  signal.throwIfAborted();
  const data = await blob.arrayBuffer();
  signal.throwIfAborted();
  const bytes = new Uint8Array(data);
  const dimensions = parseRasterDimensions(bytes, "gif");
  if (
    !matchesRasterSignature(bytes, "gif") ||
    !dimensions ||
    !gifFrameBudget(dimensions.width, dimensions.height, 1)
  )
    return null;

  const { width, height } = dimensions;
  const decoder = new Decoder({
    data,
    type: "image/gif",
    preferAnimation: true,
  });
  function close() {
    signal.removeEventListener("abort", close);
    if (!decoder.closed) decoder.close();
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    await Promise.all([decoder.tracks.ready, decoder.completed]);
    signal.throwIfAborted();
    const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
    if (!gifFrameBudget(width, height, count)) {
      close();
      return null;
    }

    return {
      count,
      close,
      async read(index, frameSignal) {
        signal.throwIfAborted();
        frameSignal.throwIfAborted();
        if (!Number.isInteger(index) || index < 0 || index >= count)
          throw new RangeError("GIF frame index");
        function cancel() {
          if (!decoder.closed) decoder.reset();
        }
        frameSignal.addEventListener("abort", cancel, { once: true });
        try {
          const { image, complete } = await decoder.decode({
            frameIndex: index,
            completeFramesOnly: true,
          });
          try {
            frameSignal.throwIfAborted();
            signal.throwIfAborted();
            if (
              !complete ||
              image.displayWidth !== width ||
              image.displayHeight !== height
            )
              throw new Error("GIF frame dimensions");
            const canvas = new OffscreenCanvas(width, height);
            const context = canvas.getContext("2d");
            if (!context) throw new Error("canvas unavailable");
            context.drawImage(image, 0, 0);
            return {
              width,
              height,
              levels: 1,
              encoding: "srgb",
              pixels: new Uint8ClampedArray(
                context.getImageData(0, 0, width, height).data,
              ),
              duration: gifFrameDelay(image.duration),
            };
          } finally {
            image.close();
          }
        } finally {
          frameSignal.removeEventListener("abort", cancel);
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
