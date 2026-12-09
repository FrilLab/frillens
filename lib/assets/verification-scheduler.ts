import type { Asset } from "../../types/asset";
import { processingMetrics } from "../runtime/processing-metrics";
import type { OperationHandle } from "../runtime/session";

export type VerificationLane = "font" | "raster" | "heavy";
type Lane = VerificationLane;

/** Keep verification independent of mounted previews. The session's resource
 * budget remains authoritative; slots only limit the number of admitted jobs.
 */
export function createVerificationScheduler(
  scope: OperationHandle,
  select: (lane: Lane, attempted: ReadonlySet<number>) => Asset | undefined,
  verify: (lane: Lane, asset: Asset) => Promise<"retry" | undefined>,
  onExhausted?: (asset: Asset) => void,
) {
  const attempted = new Set<number>();
  const retries = new Set<number>();
  const slots: { lane: Lane; busy: boolean; scheduled: boolean }[] = [
    { lane: "font", busy: false, scheduled: false },
    { lane: "raster", busy: false, scheduled: false },
    { lane: "raster", busy: false, scheduled: false },
    { lane: "heavy", busy: false, scheduled: false },
  ];

  function schedule(slot: (typeof slots)[number], delay: number) {
    if (!scope.isCurrent() || slot.busy || slot.scheduled) return;
    slot.scheduled = true;
    scope.setTimeout(() => {
      slot.scheduled = false;
      if (!scope.isCurrent()) return;
      const asset = select(slot.lane, attempted);
      if (!asset) return;
      attempted.add(asset.id);
      slot.busy = true;
      const finish = processingMetrics.start("verify", slot.lane);
      void Promise.resolve()
        .then(() => {
          if (scope.isCurrent()) return verify(slot.lane, asset);
        })
        .then((outcome) => {
          finish(
            !scope.isCurrent()
              ? "cancelled"
              : outcome === "retry"
                ? "error"
                : "ok",
          );
          if (!scope.isCurrent() || outcome !== "retry") return;
          if (retries.has(asset.id)) {
            onExhausted?.(asset);
            return;
          }
          retries.add(asset.id);
          scope.setTimeout(() => {
            attempted.delete(asset.id);
            wake();
          }, 500);
        })
        .catch(() => {
          // A failed candidate must never stop the other slots.
          finish(scope.isCurrent() ? "error" : "cancelled");
        })
        .finally(() => {
          slot.busy = false;
          schedule(slot, 25);
        });
    }, delay);
  }

  function wake(delay = 0) {
    for (const slot of slots) schedule(slot, delay);
  }

  return { wake };
}
