import { processingMetrics } from "./processing-metrics";
import { SessionOperationError, withOperationTimeout } from "./session";

/** A timed-out native promise still occupies capacity until it settles.
 * Late resources are disposed rather than handed back to a stale caller.
 */
export function createNativePreviewGate(
  capacity: number,
  operation: string,
  waitForCapacity = false,
) {
  let active = 0;
  const available = new Set<() => void>();
  return async function run<T>(
    start: () => Promise<T>,
    signal: AbortSignal,
    timeoutMs: number,
    disposeLate?: (value: T) => void,
  ): Promise<T> {
    signal.throwIfAborted();
    const deadline = waitForCapacity ? performance.now() + timeoutMs : 0;
    while (active >= capacity) {
      if (!waitForCapacity) throw new Error("native_preview_busy");
      // Cancelling a view operation can leave native work running. Wait for
      // actual settlement within the same deadline.
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new SessionOperationError("timeout");
      let wake = () => {};
      const slot = new Promise<void>((resolve) => {
        wake = resolve;
        available.add(resolve);
      });
      try {
        await withOperationTimeout(slot, remaining, signal);
      } finally {
        available.delete(wake);
      }
      signal.throwIfAborted();
    }
    const remaining = waitForCapacity
      ? deadline - performance.now()
      : timeoutMs;
    if (remaining <= 0) throw new SessionOperationError("timeout");
    active++;
    const finish = processingMetrics.start("preview", operation);
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    });
    const release = () => {
      active--;
      for (const wake of available) wake();
      available.clear();
    };
    void work.then(release, release);
    try {
      const result = await withOperationTimeout(work, remaining, signal);
      finish();
      return result;
    } catch (error) {
      if (disposeLate)
        void work.then(
          (value) => {
            try {
              disposeLate(value);
            } catch {}
          },
          () => {},
        );
      finish(signal.aborted ? "cancelled" : "error");
      throw error;
    }
  };
}

export const decodeRasterPreview = createNativePreviewGate(
  2,
  "image.decode",
  true,
);
export const encodeCanvasPreview = createNativePreviewGate(
  2,
  "canvas.encode",
  true,
);
export const loadModelPreview = createNativePreviewGate(1, "model.load", true);

export const loadDetailModel = createNativePreviewGate(1, "detail.model.load");
export const decodeDetailBitmap = createNativePreviewGate(2, "detail.bitmap");
export const decodeAnimationFrame = createNativePreviewGate(2, "detail.frame");
