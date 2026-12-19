import type { Asset } from "../../types/asset";
import { processingMetrics } from "../runtime/processing-metrics";
import type { OperationHandle } from "../runtime/session";

export type VerificationLane = "font" | "raster" | "heavy";
type Lane = VerificationLane;

export type VerificationOutcome = "retry" | "defer" | undefined;

export interface VerificationSchedulerStats {
  activeSlots: number;
  scheduledSlots: number;
  startedCount: number;
  completedCount: number;
  retryCount: number;
  deferredCount: number;
  settled: boolean;
}

const MAX_REQUEUE_ATTEMPTS = 4;
const MAX_TRANSIENT_RETRIES = 1;

/** Keep verification independent of mounted previews. The session's resource
 * budget remains authoritative; slots only limit the number of admitted jobs.
 */
export function createVerificationScheduler(
  scope: OperationHandle,
  select: (
    lane: Lane,
    attempted: ReadonlySet<number>,
    prioritized: ReadonlySet<number>,
  ) => Asset | undefined,
  verify: (lane: Lane, asset: Asset) => Promise<VerificationOutcome>,
  onExhausted?: (asset: Asset) => void,
) {
  const attempted = new Set<number>();
  const activeIds = new Set<number>();
  const retryCounts = new Map<number, number>();
  const prioritized = new Set<number>();
  const requeueCounts = new Map<number, number>();
  let pendingRetryTimers = 0;
  let startedCount = 0;
  let completedCount = 0;
  let retryCount = 0;
  let deferredCount = 0;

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
      const asset = select(slot.lane, attempted, prioritized);
      if (!asset) return;
      prioritized.delete(asset.id);
      attempted.add(asset.id);
      activeIds.add(asset.id);
      slot.busy = true;
      startedCount += 1;
      const finish = processingMetrics.start("verify", slot.lane);
      void Promise.resolve()
        .then(() => {
          if (scope.isCurrent()) return verify(slot.lane, asset);
          return undefined;
        })
        .then((outcome) => {
          finish(
            !scope.isCurrent()
              ? "cancelled"
              : outcome === "retry"
                ? "error"
                : "ok",
          );
          if (!scope.isCurrent()) return;
          if (outcome === "defer") {
            deferredCount += 1;
            attempted.delete(asset.id);
            return;
          }
          if (outcome !== "retry") {
            completedCount += 1;
            return;
          }
          const retries = retryCounts.get(asset.id) ?? 0;
          if (retries >= MAX_TRANSIENT_RETRIES) {
            completedCount += 1;
            onExhausted?.(asset);
            return;
          }
          retryCount += 1;
          retryCounts.set(asset.id, retries + 1);
          pendingRetryTimers += 1;
          scope.setTimeout(() => {
            pendingRetryTimers = Math.max(0, pendingRetryTimers - 1);
            if (!scope.isCurrent()) return;
            attempted.delete(asset.id);
            wake();
          }, 500);
        })
        .catch(() => {
          // A failed candidate must never stop the other slots.
          completedCount += 1;
          finish(scope.isCurrent() ? "error" : "cancelled");
        })
        .finally(() => {
          activeIds.delete(asset.id);
          slot.busy = false;
          schedule(slot, 25);
        });
    }, delay);
  }

  function wake(delay = 0) {
    for (const slot of slots) schedule(slot, delay);
  }

  /** Re-admit bounded eligible asset IDs (e.g. after host permission approval or sprite completion). */
  function requeue(
    ids: Iterable<number>,
    priorityIds?: Iterable<number>,
  ): number[] {
    if (!scope.isCurrent()) return [];
    const prioritySet = new Set(priorityIds ?? []);
    const requested = new Set<number>();
    const admitted: number[] = [];
    for (const id of ids) {
      if (requested.has(id) || activeIds.has(id)) continue;
      requested.add(id);
      const count = requeueCounts.get(id) ?? 0;
      if (count >= MAX_REQUEUE_ATTEMPTS) continue;
      requeueCounts.set(id, count + 1);
      attempted.delete(id);
      retryCounts.delete(id);
      if (prioritySet.has(id)) prioritized.add(id);
      admitted.push(id);
    }
    if (admitted.length > 0) wake(0);
    return admitted;
  }

  /** Update visible/selected priority hints without affecting verification eligibility. */
  function setPriority(ids: Iterable<number>) {
    if (!scope.isCurrent()) return;
    prioritized.clear();
    for (const id of ids) {
      prioritized.add(id);
    }
  }

  function getStats(): VerificationSchedulerStats {
    const activeSlots = slots.filter((slot) => slot.busy).length;
    const scheduledSlots = slots.filter((slot) => slot.scheduled).length;
    return {
      activeSlots,
      scheduledSlots,
      startedCount,
      completedCount,
      retryCount,
      deferredCount,
      settled:
        activeSlots === 0 && scheduledSlots === 0 && pendingRetryTimers === 0,
    };
  }

  function isActive(id: number): boolean {
    return activeIds.has(id);
  }

  return { wake, requeue, setPriority, getStats, isActive };
}
