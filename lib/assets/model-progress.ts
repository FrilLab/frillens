export const MODEL_STAGES = [
  "waiting",
  "download",
  "verify",
  "prepare",
  "open",
] as const;
export type ModelStage = (typeof MODEL_STAGES)[number];

export interface ModelProgress {
  stage: ModelStage;
  completed: number;
  total: number;
  /** Where this stage starts when no earlier stage ran. */
  from?: number;
}

/** Share of the bar given to each stage. Transfer dominates on real networks. */
const RANGES: Record<ModelStage, readonly [number, number]> = {
  waiting: [0, 0],
  download: [0, 70],
  verify: [70, 85],
  prepare: [85, 95],
  open: [95, 100],
};

export function isModelStage(value: unknown): value is ModelStage {
  return MODEL_STAGES.some((stage) => stage === value);
}

/** Completed work, not a time estimate. */
export function modelProgressPercent({
  stage,
  completed,
  total,
  from,
}: ModelProgress): number {
  const [initial, end] = RANGES[stage];
  const start = from ?? initial;
  const share = total > 0 ? Math.min(1, Math.max(0, completed / total)) : 0;
  return Math.floor(start + (end - start) * share);
}

/** Keeps frequent updates out of the surrounding view's render. */
export function createModelProgressStore() {
  let current: ModelProgress | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: ModelProgress | null) {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type ModelProgressStore = ReturnType<typeof createModelProgressStore>;
