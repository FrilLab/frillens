type Outcome = "ok" | "error" | "cancelled";
type Stage = "queue" | "worker" | "verify" | "acquire" | "preview" | "publish";
export interface ProcessingMetric {
  stage: Stage;
  count: number;
  errors: number;
  cancelled: number;
  totalMs: number;
  maxMs: number;
}

/** Fixed-size aggregate metrics; no URLs, filenames, payloads or telemetry. */
export function createProcessingMetrics(
  enabled: boolean,
  clock = () => performance.now(),
) {
  const entries = new Map<string, ProcessingMetric>();
  let generation = 0;
  return {
    start(stage: Stage, operation: string = stage) {
      if (!enabled) return (_outcome?: Outcome) => {};
      const started = clock();
      const revision = generation;
      let finished = false;
      return (outcome: Outcome = "ok") => {
        if (finished || revision !== generation) return;
        finished = true;
        const key = `${stage}:${operation}`;
        if (!entries.has(key) && entries.size >= 64) return;
        const entry = entries.get(key) ?? {
          stage,
          count: 0,
          errors: 0,
          cancelled: 0,
          totalMs: 0,
          maxMs: 0,
        };
        const elapsed = Math.max(0, clock() - started);
        entry.count++;
        if (outcome === "error") entry.errors++;
        if (outcome === "cancelled") entry.cancelled++;
        entry.totalMs += elapsed;
        entry.maxMs = Math.max(entry.maxMs, elapsed);
        entries.set(key, entry);
      };
    },
    snapshot() {
      return Object.fromEntries(
        [...entries].map(([key, value]) => [key, { ...value }]),
      );
    },
    clear() {
      generation++;
      entries.clear();
    },
  };
}

export const processingMetrics = createProcessingMetrics(import.meta.env.DEV);

// Available only in the local extension development context.
if (import.meta.env.DEV && typeof window !== "undefined") {
  Object.defineProperty(window, "__frillensProcessingMetrics", {
    configurable: true,
    value: () => processingMetrics.snapshot(),
  });
}
