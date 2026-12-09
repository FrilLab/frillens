import { processingMetrics } from "./processing-metrics";
import { withOperationTimeout } from "./session";

/** A timed-out native promise still occupies capacity until it settles.
 * Late resources are disposed rather than handed back to a stale caller.
 */
export function createNativePreviewGate(capacity: number, operation: string) {
  let active = 0;
  return async function run<T>(
    start: () => Promise<T>,
    signal: AbortSignal,
    timeoutMs: number,
    disposeLate?: (value: T) => void,
  ): Promise<T> {
    signal.throwIfAborted();
    if (active >= capacity) throw new Error("native_preview_busy");
    active++;
    const finish = processingMetrics.start("preview", operation);
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    });
    const release = () => {
      active--;
    };
    void work.then(release, release);
    try {
      const result = await withOperationTimeout(work, timeoutMs, signal);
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

export const decodeRasterPreview = createNativePreviewGate(2, "image.decode");
export const encodeCanvasPreview = createNativePreviewGate(2, "canvas.encode");
export const loadModelPreview = createNativePreviewGate(1, "model.load");

export const loadDetailModel = createNativePreviewGate(1, "detail.model.load");
export const decodeDetailBitmap = createNativePreviewGate(2, "detail.bitmap");
export const decodeAnimationFrame = createNativePreviewGate(2, "detail.frame");
