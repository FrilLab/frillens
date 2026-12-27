import { isModelStage, type ModelStage } from "../assets/model-progress";
import { processingMetrics } from "../runtime/processing-metrics";
import {
  nextTaskIndex,
  type TaskPriority,
  taskPriority,
} from "../runtime/task-priority";
import {
  hasJobId,
  type Job,
  type JobResult,
  matchesResult,
  type Request,
} from "./protocol";

export class ProcessingError extends Error {
  constructor(
    readonly code:
      | "invalid"
      | "limit"
      | "unavailable"
      | "timeout"
      | "queue_timeout"
      | "cancelled",
  ) {
    super(code);
  }
}

interface Pending {
  request: Request & { kind: "run" };
  resolve: (value: unknown) => void;
  reject: (error: ProcessingError) => void;
  cleanup: () => void;
  start: () => void;
  cancelling: boolean;
  priority: TaskPriority;
  queuedAt: number;
  progress?: (completed: number, total: number, stage?: ModelStage) => void;
  /** Restart the deadline while a long stream keeps moving. */
  extend: () => void;
}

export class AssetWorker {
  private worker: Worker | undefined;
  private current: Pending | undefined;
  private queue: Pending[] = [];
  private nextId = 0;
  private nextSession = 0;
  private sessions = new WeakMap<AbortSignal, number>();

  constructor(
    private readonly create = () =>
      new Worker(new URL("./asset.worker.ts", import.meta.url), {
        type: "module",
      }),
  ) {}

  run<T extends Job>(
    job: T,
    signal?: AbortSignal,
    progress?: Pending["progress"],
  ): Promise<JobResult<T>> {
    if (signal?.aborted)
      return Promise.reject(new ProcessingError("cancelled"));
    if (this.queue.length >= 4)
      return Promise.reject(new ProcessingError("limit"));
    let session = 0;
    if (signal) {
      session = this.sessions.get(signal) ?? ++this.nextSession;
      this.sessions.set(signal, session);
    }
    return new Promise((resolve, reject) => {
      const finishQueue = processingMetrics.start("queue", job.operation);
      let finishWorker: ReturnType<typeof processingMetrics.start> | undefined;
      let cancellationTimer: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        if (this.current === pending) {
          pending.cancelling = true;
          const { id, session } = pending.request;
          try {
            this.worker?.postMessage({
              id,
              session,
              kind: "cancel",
            } satisfies Request);
          } catch {
            // A disconnected Worker is handled by the same cleanup path.
          }
          // Give chunk readers time to release their sources. A synchronous
          // parser might never receive the cancellation message.
          cancellationTimer = setTimeout(() => {
            this.reset();
            this.finish(new ProcessingError("cancelled"));
          }, 100);
        } else {
          this.queue = this.queue.filter((item) => item !== pending);
          pending.cleanup();
          pending.reject(new ProcessingError("cancelled"));
        }
      };
      const queueTimer = setTimeout(() => {
        this.queue = this.queue.filter((item) => item !== pending);
        pending.cleanup();
        pending.reject(new ProcessingError("queue_timeout"));
      }, 20_000);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pending: Pending = {
        request: { kind: "run", id: ++this.nextId, session, job },
        resolve: (value) => {
          finishWorker?.();
          resolve(value as JobResult<T>);
        },
        reject: (error) => {
          const outcome = error.code === "cancelled" ? "cancelled" : "error";
          finishQueue(outcome);
          finishWorker?.(outcome);
          reject(error);
        },
        cancelling: false,
        priority: taskPriority(signal),
        queuedAt: Date.now(),
        start: () => {
          clearTimeout(queueTimer);
          finishQueue();
          finishWorker = processingMetrics.start("worker", job.operation);
          pending.extend();
        },
        extend: () => {
          clearTimeout(timer);
          timer = setTimeout(
            () => {
              this.reset();
              this.finish(
                new ProcessingError(
                  pending.cancelling ? "cancelled" : "timeout",
                ),
              );
            },
            job.operation === "raster.stream" ||
              job.operation === "raster.disk-preview" ||
              job.operation === "model.stream" ||
              job.operation === "archive.stream"
              ? 120_000
              : job.operation === "archive.write"
                ? 30_000
                : job.operation === "raster.inspect"
                  ? 20_000
                  : 10_000,
          );
        },
        cleanup: () => {
          clearTimeout(queueTimer);
          clearTimeout(timer);
          clearTimeout(cancellationTimer);
          signal?.removeEventListener("abort", cancel);
        },
        ...(progress ? { progress } : {}),
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.queue.push(pending);
      this.pump();
    });
  }

  close() {
    this.reset();
    const pending = [...this.queue, ...(this.current ? [this.current] : [])];
    this.queue = [];
    this.current = undefined;
    for (const item of pending) {
      item.cleanup();
      item.reject(new ProcessingError("cancelled"));
    }
  }

  private reset() {
    this.worker?.terminate();
    this.worker = undefined;
  }

  private finish(error: ProcessingError | null, value?: unknown) {
    const item = this.current;
    this.current = undefined;
    item?.cleanup();
    if (error) item?.reject(error);
    else item?.resolve(value);
    this.pump();
  }

  private pump() {
    if (this.current || !this.queue.length) return;
    const index = nextTaskIndex(this.queue);
    [this.current] = this.queue.splice(index, 1);
    this.current?.start();
    try {
      if (!this.worker) {
        const worker = this.create();
        this.worker = worker;
        const failed = () => {
          if (this.worker !== worker) return;
          this.reset();
          this.finish(new ProcessingError("unavailable"));
        };
        worker.onerror = failed;
        worker.onmessageerror = failed;
        worker.onmessage = ({ data }: MessageEvent<unknown>) => {
          const item = this.current;
          if (
            this.worker !== worker ||
            !item ||
            !hasJobId(data) ||
            item.request.id !== data.id ||
            item.request.session !== data.session
          )
            return;
          if (item.cancelling) {
            if (data.kind !== "progress") {
              this.reset();
              this.finish(new ProcessingError("cancelled"));
            }
            return;
          }
          if (
            data.kind === "progress" &&
            typeof data.completed === "number" &&
            typeof data.total === "number" &&
            data.completed >= 0 &&
            data.completed <= data.total
          ) {
            if (item.request.job.operation === "model.stream") item.extend();
            item.progress?.(
              data.completed,
              data.total,
              isModelStage(data.stage) ? data.stage : undefined,
            );
          } else if (
            data.kind === "result" &&
            matchesResult(item.request.job, data.result)
          ) {
            this.finish(null, data.result);
          } else if (data.kind === "cancelled") {
            this.finish(new ProcessingError("cancelled"));
          } else if (data.kind === "error") {
            this.finish(
              new ProcessingError(
                data.code === "invalid" || data.code === "limit"
                  ? data.code
                  : "unavailable",
              ),
            );
          } else {
            failed();
          }
        };
      }
      const request = this.current?.request;
      if (
        request?.job.operation === "raster.stream" ||
        request?.job.operation === "raster.disk-preview" ||
        request?.job.operation === "model.stream"
      ) {
        this.worker.postMessage(request, [request.job.stream]);
      } else if (request?.job.operation === "archive.stream") {
        this.worker.postMessage(request, [
          request.job.entries,
          request.job.output,
        ]);
      } else if (request?.job.operation === "archive.write") {
        this.worker.postMessage(request, [request.job.output]);
      } else {
        this.worker.postMessage(request);
      }
    } catch {
      this.reset();
      this.finish(new ProcessingError("unavailable"));
    }
  }
}

export function createAssetWorkerPool(createLane = () => new AssetWorker()) {
  const interactive = createLane();
  const streaming = createLane();
  const fonts = createLane();
  const exporting = createLane();

  return {
    run<T extends Job>(
      job: T,
      signal?: AbortSignal,
      progress?: Pending["progress"],
    ): Promise<JobResult<T>> {
      const lane =
        job.operation === "font.inspect"
          ? fonts
          : job.operation === "archive.write" ||
              job.operation === "archive.stream"
            ? exporting
            : job.operation === "raster.stream" ||
                job.operation === "raster.disk-preview" ||
                job.operation === "model.stream"
              ? streaming
              : interactive;
      return lane.run(job, signal, progress);
    },
    close() {
      interactive.close();
      streaming.close();
      fonts.close();
      exporting.close();
    },
  };
}

export const assetWorker = createAssetWorkerPool();

if (typeof window !== "undefined")
  window.addEventListener("pagehide", () => assetWorker.close());
