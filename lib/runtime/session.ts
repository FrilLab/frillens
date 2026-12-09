export type SessionErrorReason =
  | "cancelled"
  | "timeout"
  | "eval_failed"
  | "unavailable"
  | "blocked";

export class SessionOperationError extends Error {
  readonly reason: SessionErrorReason;

  constructor(reason: SessionErrorReason, message?: string) {
    super(message ?? reason);
    this.name = "SessionOperationError";
    this.reason = reason;
  }
}

export interface OperationHandle {
  readonly revision: number;
  readonly signal: AbortSignal;
  isCurrent: () => boolean;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  cancel: () => void;
}

export interface OperationScope {
  readonly revision: number;
  begin: () => OperationHandle;
  invalidate: () => number;
  isCurrent: (rev: number) => boolean;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  dispose: () => void;
}

/**
 * Coordinates generation-based cancellation and operation-owned timers so late
 * callbacks or stale timeouts never mutate newer session state.
 */
export function createOperationScope(): OperationScope {
  let revision = 0;
  let controller = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function clearAllTimers() {
    for (const id of timers) {
      clearTimeout(id);
    }
    timers.clear();
  }

  function clearOwnedTimeout(id: ReturnType<typeof setTimeout>) {
    if (timers.has(id)) {
      timers.delete(id);
      clearTimeout(id);
    }
  }

  function scheduleOwnedTimeout(
    fn: () => void,
    ms: number,
    expectedRevision: number,
  ): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      timers.delete(id);
      if (revision === expectedRevision) fn();
    }, ms);
    timers.add(id);
    return id;
  }

  function invalidate(): number {
    revision += 1;
    controller.abort();
    controller = new AbortController();
    clearAllTimers();
    return revision;
  }

  function begin(): OperationHandle {
    const rev = revision;
    const opController = new AbortController();
    const onParentAbort = () => opController.abort();
    controller.signal.addEventListener("abort", onParentAbort, { once: true });

    const opTimers = new Set<ReturnType<typeof setTimeout>>();
    const cleanup = () => {
      for (const id of opTimers) {
        clearOwnedTimeout(id);
      }
      opTimers.clear();
    };
    opController.signal.addEventListener("abort", cleanup, { once: true });

    return {
      revision: rev,
      signal: opController.signal,
      isCurrent: () => rev === revision && !opController.signal.aborted,
      setTimeout: (fn: () => void, ms: number) => {
        if (rev !== revision || opController.signal.aborted) {
          return setTimeout(() => {}, 0);
        }
        const id = scheduleOwnedTimeout(
          () => {
            opTimers.delete(id);
            if (!opController.signal.aborted) fn();
          },
          ms,
          rev,
        );
        opTimers.add(id);
        return id;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout>) => {
        opTimers.delete(id);
        clearOwnedTimeout(id);
      },
      cancel: () => {
        controller.signal.removeEventListener("abort", onParentAbort);
        opController.abort();
      },
    };
  }

  return {
    get revision() {
      return revision;
    },
    begin,
    invalidate,
    isCurrent: (rev: number) => rev === revision,
    setTimeout: (fn: () => void, ms: number) =>
      scheduleOwnedTimeout(fn, ms, revision),
    clearTimeout: clearOwnedTimeout,
    dispose: () => {
      invalidate();
    },
  };
}

/**
 * Serializes async control transitions (such as start/stop/hook toggle)
 * so concurrent user actions cannot interleave out of order.
 */
export function createAsyncSerializer() {
  let tail: Promise<unknown> = Promise.resolve();
  return function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.catch(() => undefined).then(fn);
    tail = next.catch(() => undefined);
    return next;
  };
}

/**
 * Tracks component-scoped timers and clears them deterministically on unmount.
 */
export function createTrackedTimers() {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;

  return {
    set(fn: () => void, ms: number): ReturnType<typeof setTimeout> | null {
      if (disposed) return null;
      const id = setTimeout(() => {
        timers.delete(id);
        if (!disposed) fn();
      }, ms);
      timers.add(id);
      return id;
    },
    clear(id: ReturnType<typeof setTimeout> | null | undefined) {
      if (id === null || id === undefined) return;
      timers.delete(id);
      clearTimeout(id);
    },
    clearAll() {
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
    dispose() {
      disposed = true;
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  };
}

/**
 * Aborts cleanly if the signal fires before the sleep duration elapses.
 */
export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Evaluates a fixed extension expression in the inspected DevTools tab with
 * bounded timeout and AbortSignal cancellation.
 */
export function evalInspectedWindow<T = unknown>(
  expression: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const { timeoutMs = 5000, signal } = options;
  if (signal?.aborted) {
    return Promise.reject(new SessionOperationError("cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () => {
      finish(() => reject(new SessionOperationError("cancelled")));
    };
    const timer = setTimeout(() => {
      finish(() => reject(new SessionOperationError("timeout")));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      chrome.devtools.inspectedWindow.eval(
        expression,
        (result: unknown, exception: unknown) => {
          finish(() => {
            if (exception) {
              reject(new SessionOperationError("eval_failed"));
            } else {
              resolve(result as T);
            }
          });
        },
      );
    } catch {
      finish(() => reject(new SessionOperationError("unavailable")));
    }
  });
}

export function withOperationTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    // The caller has already started this promise. Consume a late rejection.
    void promise.catch(() => {});
    return Promise.reject(new SessionOperationError("cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () =>
      finish(() => reject(new SessionOperationError("cancelled")));
    const timer = setTimeout(() => {
      finish(() => reject(new SessionOperationError("timeout")));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => finish(() => resolve(val)),
      (err) => finish(() => reject(err)),
    );
  });
}
