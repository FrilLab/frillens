import type { BudgetReservation, SessionResourceBudget } from "./budget";
import { processingMetrics } from "./processing-metrics";
import { nextTaskIndex, type TaskPriority } from "./task-priority";

interface Waiter {
  key: string;
  bytes: number;
  priority: TaskPriority;
  queuedAt: number;
  signal: AbortSignal;
  obsolete?: (() => boolean) | undefined;
  finish: (reservation: BudgetReservation | null) => void;
}

/** All session source reads share the same byte budget and ordered admission.
 * Active reads are never preempted. While a large request waits, new smaller
 * reads do not continually consume the capacity it needs.
 */
export function createReadAdmission(budget: SessionResourceBudget) {
  const waiting: Waiter[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function pump() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    while (waiting.length) {
      const index = nextTaskIndex(waiting);
      const entry = waiting[index];
      if (!entry) return;
      if (
        entry.signal.aborted ||
        entry.obsolete?.() ||
        Date.now() - entry.queuedAt >= 10_000
      ) {
        entry.finish(null);
        continue;
      }
      const reservation = budget.reserveRead(entry.key, entry.bytes);
      if (reservation) {
        entry.finish(reservation);
        continue;
      }
      if (!budget.snapshot().inFlightReads) {
        entry.finish(null);
        continue;
      }
      timer = setTimeout(pump, 25);
      return;
    }
  }

  return {
    reserve(
      key: string,
      bytes: number,
      priority: TaskPriority,
      signal: AbortSignal,
      obsolete?: () => boolean,
    ): BudgetReservation | null | Promise<BudgetReservation | null> {
      if (signal.aborted || obsolete?.() || waiting.length >= 200) return null;
      if (!waiting.length) {
        const immediate = budget.reserveRead(key, bytes);
        if (immediate || !budget.snapshot().inFlightReads) return immediate;
      }
      const metric = processingMetrics.start("queue", `read.${priority}`);
      return new Promise((resolve) => {
        const abort = () => {
          entry.finish(null);
          pump();
        };
        const entry: Waiter = {
          key,
          bytes,
          priority,
          signal,
          obsolete,
          queuedAt: Date.now(),
          finish(reservation) {
            const index = waiting.indexOf(entry);
            if (index === -1) return;
            waiting.splice(index, 1);
            signal.removeEventListener("abort", abort);
            metric(
              signal.aborted
                ? "cancelled"
                : reservation || obsolete?.()
                  ? "ok"
                  : "error",
            );
            resolve(reservation);
          },
        };
        waiting.push(entry);
        signal.addEventListener("abort", abort, { once: true });
        pump();
      });
    },
  };
}
