import type { Asset } from "../../types/asset";
import type { OperationHandle } from "../runtime/session";

type Lane = "font" | "raster";

/** Keep verification independent of mounted previews. The session's resource
 * budget remains authoritative; slots only limit the number of admitted jobs.
 */
export function createVerificationScheduler(
  scope: OperationHandle,
  select: (lane: Lane, attempted: ReadonlySet<number>) => Asset | undefined,
  verify: (lane: Lane, asset: Asset) => Promise<unknown>,
) {
  const attempted = new Set<number>();
  const slots: { lane: Lane; busy: boolean; scheduled: boolean }[] = [
    { lane: "font", busy: false, scheduled: false },
    { lane: "raster", busy: false, scheduled: false },
    { lane: "raster", busy: false, scheduled: false },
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
      void Promise.resolve()
        .then(() => {
          if (scope.isCurrent()) return verify(slot.lane, asset);
        })
        .catch(() => {
          // A failed candidate must never stop the other slots.
        })
        .finally(() => {
          slot.busy = false;
          schedule(slot, 25);
        });
    }, delay);
  }

  return {
    wake(delay = 0) {
      for (const slot of slots) schedule(slot, delay);
    },
  };
}
