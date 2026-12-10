import {
  isActiveOperationStage,
  isTerminalOperationStage,
  type OperationProgress,
  type OperationStage,
} from "../../types/operation";
import {
  computeOperationPercent,
  mergeOperationUpdate,
  retainedOperationHistory,
  TransferRateTracker,
} from "./operation-progress";

export const OPERATIONS_STORAGE_NAMESPACE = "frillens-operations-v1";
export const OPERATION_MESSAGE_TYPE = "frillens-operations";

const NATIVE_POLL_INTERVAL_MS = 750;
const STORAGE_WRITE_THROTTLE_MS = 250;

const VALID_STAGES: ReadonlySet<OperationStage> = new Set([
  "queued",
  "preparing",
  "acquiring",
  "validating",
  "downloading",
  "decoding",
  "processing",
  "compressing",
  "muxing",
  "finalizing",
  "saving",
  "completed",
  "cancelled",
  "interrupted",
  "failed",
]);

export function isValidOperationProgress(
  value: unknown,
): value is OperationProgress {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const op = value as Partial<OperationProgress>;
  return (
    typeof op.id === "string" &&
    op.id.length > 0 &&
    op.id.length <= 64 &&
    typeof op.name === "string" &&
    op.name.length > 0 &&
    op.name.length <= 260 &&
    typeof op.kind === "string" &&
    op.kind.length > 0 &&
    op.kind.length <= 64 &&
    typeof op.stage === "string" &&
    VALID_STAGES.has(op.stage as OperationStage) &&
    typeof op.startedAt === "number" &&
    Number.isFinite(op.startedAt) &&
    typeof op.updatedAt === "number" &&
    Number.isFinite(op.updatedAt) &&
    typeof op.cancellable === "boolean" &&
    (op.browserDownloadId === undefined ||
      (typeof op.browserDownloadId === "number" &&
        Number.isSafeInteger(op.browserDownloadId) &&
        op.browserDownloadId >= 0))
  );
}

export interface OperationCoordinator {
  hydrateAndReconcile(): Promise<OperationProgress[]>;
  list(): Promise<OperationProgress[]>;
  upsert(op: OperationProgress): Promise<OperationProgress | null>;
  attachBrowserDownload(
    operationId: string,
    browserDownloadId: number,
  ): Promise<OperationProgress | null>;
  cancel(operationId: string): Promise<OperationProgress | null>;
  openFile(operationId: string): Promise<boolean>;
  showInFolder(operationId: string): Promise<boolean>;
  clearCompleted(): Promise<OperationProgress[]>;
  dispose(): void;
}

export function createOperationCoordinator(options?: {
  pollIntervalMs?: number;
  writeThrottleMs?: number;
}): OperationCoordinator {
  const pollIntervalMs = options?.pollIntervalMs ?? NATIVE_POLL_INTERVAL_MS;
  const writeThrottleMs = options?.writeThrottleMs ?? STORAGE_WRITE_THROTTLE_MS;

  const operations = new Map<string, OperationProgress>();
  const browserDownloadToOpId = new Map<number, string>();
  const trackers = new Map<string, TransferRateTracker>();

  let hydrated = false;
  let hydratePromise: Promise<void> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPersistAt = 0;
  let disposed = false;

  async function ownedDownload(id: number) {
    if (!chrome.runtime?.id || !chrome.downloads?.search) return undefined;
    const [item] = await chrome.downloads.search({ id }).catch(() => []);
    return item?.id === id && item.byExtensionId === chrome.runtime.id
      ? item
      : undefined;
  }

  function canBindDownload(operationId: string, id: number) {
    const existing = operations.get(operationId);
    const owner = browserDownloadToOpId.get(id);
    return (
      (!owner || owner === operationId) &&
      (existing?.browserDownloadId === undefined ||
        existing.browserDownloadId === id)
    );
  }

  function sortedSnapshot(): OperationProgress[] {
    return retainedOperationHistory([...operations.values()]);
  }

  function trimStore(): void {
    const keep = new Set(sortedSnapshot().map((op) => op.id));
    for (const [id, op] of operations) {
      if (!keep.has(id) && isTerminalOperationStage(op.stage)) {
        operations.delete(id);
        trackers.delete(id);
        if (op.browserDownloadId !== undefined) {
          browserDownloadToOpId.delete(op.browserDownloadId);
        }
      }
    }
  }

  async function flushPersist(): Promise<void> {
    if (disposed) return;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    trimStore();
    lastPersistAt = Date.now();
    if (typeof chrome === "undefined" || !chrome.storage?.session) return;
    try {
      await chrome.storage.session.set({
        [OPERATIONS_STORAGE_NAMESPACE]: sortedSnapshot(),
      });
    } catch {
      // Ignore transient storage errors
    }
  }

  function schedulePersist(immediate: boolean): void {
    if (disposed) return;
    if (immediate) {
      void flushPersist();
      return;
    }
    const elapsed = Date.now() - lastPersistAt;
    if (elapsed >= writeThrottleMs) {
      void flushPersist();
      return;
    }
    if (persistTimer === null) {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        void flushPersist();
      }, writeThrottleMs - elapsed);
    }
  }

  function hasActiveNativeDownloads(): boolean {
    for (const op of operations.values()) {
      if (
        op.browserDownloadId !== undefined &&
        isActiveOperationStage(op.stage)
      ) {
        return true;
      }
    }
    return false;
  }

  function syncPolling(): void {
    if (disposed) return;
    if (hasActiveNativeDownloads()) {
      if (pollTimer === null) {
        pollTimer = setInterval(() => {
          void pollActiveNativeDownloads();
        }, pollIntervalMs);
      }
    } else if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function applyBrowserDownloadItem(
    opId: string,
    item: chrome.downloads.DownloadItem | undefined,
  ): boolean {
    const existing = operations.get(opId);
    if (!existing) return false;
    if (isTerminalOperationStage(existing.stage)) {
      trackers.delete(opId);
      return false;
    }

    const now = Date.now();
    if (!item) {
      const updated = mergeOperationUpdate(existing, {
        ...existing,
        stage: "interrupted",
        cancellable: false,
        retryable: true,
        error: "originalDownloadInterrupted",
        updatedAt: now,
      });
      operations.set(opId, updated);
      trackers.delete(opId);
      return true;
    }

    if (item.state === "complete") {
      const total =
        item.totalBytes > 0
          ? item.totalBytes
          : item.bytesReceived > 0
            ? item.bytesReceived
            : existing.totalBytes;
      const updated = mergeOperationUpdate(existing, {
        ...existing,
        stage: "completed",
        completedBytes:
          item.bytesReceived > 0
            ? item.bytesReceived
            : (total ?? existing.completedBytes),
        ...(total !== undefined ? { totalBytes: total } : {}),
        progress: 100,
        cancellable: false,
        updatedAt: now,
      });
      operations.set(opId, updated);
      trackers.delete(opId);
      return true;
    }

    if (item.state === "interrupted") {
      const cancelledByUser = item.error === "USER_CANCELED";
      const updated = mergeOperationUpdate(existing, {
        ...existing,
        stage: cancelledByUser ? "cancelled" : "interrupted",
        cancellable: false,
        retryable: !cancelledByUser,
        ...(!cancelledByUser ? { error: "originalDownloadInterrupted" } : {}),
        updatedAt: now,
      });
      operations.set(opId, updated);
      trackers.delete(opId);
      return true;
    }

    // in_progress
    let tracker = trackers.get(opId);
    if (!tracker) {
      tracker = new TransferRateTracker();
      trackers.set(opId, tracker);
    }
    const bytesReceived = Math.max(0, item.bytesReceived || 0);
    const totalBytes =
      item.totalBytes > 0 ? item.totalBytes : existing.totalBytes;
    tracker.record(bytesReceived, now);
    const rate = tracker.rate();
    const eta = tracker.etaSeconds(bytesReceived, totalBytes);

    const next: OperationProgress = {
      ...existing,
      stage: existing.stage === "saving" ? "saving" : "downloading",
      completedBytes: bytesReceived,
      ...(totalBytes !== undefined ? { totalBytes } : {}),
      ...(rate !== undefined ? { transferRate: rate } : {}),
      ...(eta !== undefined ? { estimatedRemainingSeconds: eta } : {}),
      updatedAt: now,
    };
    const merged = mergeOperationUpdate(existing, next);
    const changed =
      merged.stage !== existing.stage ||
      merged.completedBytes !== existing.completedBytes ||
      merged.totalBytes !== existing.totalBytes ||
      merged.progress !== existing.progress ||
      merged.transferRate !== existing.transferRate ||
      merged.estimatedRemainingSeconds !== existing.estimatedRemainingSeconds;

    if (changed) {
      operations.set(opId, merged);
    }
    return changed;
  }

  async function reconcileNativeOperation(opId: string): Promise<boolean> {
    const existing = operations.get(opId);
    if (
      !existing ||
      existing.browserDownloadId === undefined ||
      isTerminalOperationStage(existing.stage)
    ) {
      return false;
    }
    if (typeof chrome === "undefined" || !chrome.downloads?.search) {
      return false;
    }
    try {
      const item = await ownedDownload(existing.browserDownloadId);
      if (operations.get(opId) !== existing) return false;
      return applyBrowserDownloadItem(opId, item);
    } catch {
      return false;
    }
  }

  async function pollActiveNativeDownloads(): Promise<void> {
    if (disposed) return;
    const activeIds: string[] = [];
    for (const [id, op] of operations) {
      if (
        op.browserDownloadId !== undefined &&
        isActiveOperationStage(op.stage)
      ) {
        activeIds.push(id);
      }
    }
    if (!activeIds.length) {
      syncPolling();
      return;
    }
    let anyChanged = false;
    let anyTerminal = false;
    for (const id of activeIds) {
      const prevStage = operations.get(id)?.stage;
      const changed = await reconcileNativeOperation(id);
      if (changed) {
        anyChanged = true;
        const nextStage = operations.get(id)?.stage;
        if (
          nextStage &&
          nextStage !== prevStage &&
          isTerminalOperationStage(nextStage)
        ) {
          anyTerminal = true;
        }
      }
    }
    syncPolling();
    if (anyChanged) {
      schedulePersist(anyTerminal);
    }
  }

  async function ensureHydrated(): Promise<void> {
    if (hydrated) return;
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      if (typeof chrome !== "undefined" && chrome.storage?.session) {
        try {
          const data = await chrome.storage.session.get(
            OPERATIONS_STORAGE_NAMESPACE,
          );
          const stored = data[OPERATIONS_STORAGE_NAMESPACE];
          if (Array.isArray(stored)) {
            const now = Date.now();
            for (const entry of stored) {
              if (!isValidOperationProgress(entry)) continue;
              const existing = operations.get(entry.id);
              if (existing) continue;
              if (
                entry.browserDownloadId !== undefined &&
                (!canBindDownload(entry.id, entry.browserDownloadId) ||
                  !(await ownedDownload(entry.browserDownloadId)))
              ) {
                // Do not restore control of another extension or user download.
                const { browserDownloadId: _drop, ...record } = entry;
                operations.set(entry.id, {
                  ...record,
                  ...(isActiveOperationStage(record.stage)
                    ? { stage: "interrupted" as const, cancellable: false }
                    : {}),
                });
                continue;
              }
              if (
                isActiveOperationStage(entry.stage) &&
                entry.browserDownloadId === undefined
              ) {
                // Non-native operation was active before service worker/view restart;
                // cannot safely assume it is still running.
                const interrupted = mergeOperationUpdate(undefined, {
                  ...entry,
                  stage: "interrupted",
                  cancellable: false,
                  retryable: true,
                  error: "operationInterruptedRestart",
                  updatedAt: now,
                });
                operations.set(entry.id, interrupted);
              } else {
                const normalized = mergeOperationUpdate(undefined, entry);
                operations.set(entry.id, normalized);
                if (normalized.browserDownloadId !== undefined) {
                  browserDownloadToOpId.set(
                    normalized.browserDownloadId,
                    normalized.id,
                  );
                }
              }
            }
          }
        } catch {
          // Ignore storage errors
        }
      }
      hydrated = true;
      await pollActiveNativeDownloads();
      await flushPersist();
    })();
    return hydratePromise;
  }

  function handleDownloadChanged(delta: chrome.downloads.DownloadDelta): void {
    if (disposed) return;
    const opId = browserDownloadToOpId.get(delta.id);
    if (!opId) return; // Track only downloads initiated by FrilLens
    if (
      delta.state?.current ||
      delta.error?.current ||
      delta.filename?.current
    ) {
      void reconcileNativeOperation(opId).then((changed) => {
        syncPolling();
        if (changed) {
          const next = operations.get(opId);
          schedulePersist(
            Boolean(next && isTerminalOperationStage(next.stage)),
          );
        }
      });
    }
  }

  if (typeof chrome !== "undefined" && chrome.downloads?.onChanged) {
    chrome.downloads.onChanged.addListener(handleDownloadChanged);
  }

  return {
    async hydrateAndReconcile() {
      await ensureHydrated();
      await pollActiveNativeDownloads();
      return sortedSnapshot();
    },

    async list() {
      await ensureHydrated();
      await pollActiveNativeDownloads();
      return sortedSnapshot();
    },

    async upsert(op: OperationProgress) {
      await ensureHydrated();
      if (!isValidOperationProgress(op)) return null;
      if (
        op.browserDownloadId !== undefined &&
        (!(await ownedDownload(op.browserDownloadId)) ||
          !canBindDownload(op.id, op.browserDownloadId))
      )
        return null;
      const existing = operations.get(op.id);
      const merged = mergeOperationUpdate(existing, op);
      operations.set(merged.id, merged);
      if (merged.browserDownloadId !== undefined) {
        browserDownloadToOpId.set(merged.browserDownloadId, merged.id);
      }
      if (isTerminalOperationStage(merged.stage)) {
        trackers.delete(merged.id);
      }
      const stageChanged = !existing || existing.stage !== merged.stage;
      syncPolling();
      schedulePersist(stageChanged || isTerminalOperationStage(merged.stage));
      return merged;
    },

    async attachBrowserDownload(
      operationId: string,
      browserDownloadId: number,
    ) {
      await ensureHydrated();
      if (!Number.isSafeInteger(browserDownloadId) || browserDownloadId < 0) {
        return null;
      }
      if (!(await ownedDownload(browserDownloadId))) return null;
      const existing = operations.get(operationId);
      if (!existing) return null;
      if (!canBindDownload(operationId, browserDownloadId)) return existing;
      const updated = mergeOperationUpdate(existing, {
        ...existing,
        browserDownloadId,
        updatedAt: Date.now(),
      });
      operations.set(operationId, updated);
      browserDownloadToOpId.set(browserDownloadId, operationId);
      await reconcileNativeOperation(operationId);
      syncPolling();
      await flushPersist();
      return operations.get(operationId) ?? updated;
    },

    async cancel(operationId: string) {
      await ensureHydrated();
      const existing = operations.get(operationId);
      if (!existing) return null;
      if (isTerminalOperationStage(existing.stage) || !existing.cancellable) {
        return existing;
      }
      const cancelled = mergeOperationUpdate(existing, {
        ...existing,
        stage: "cancelled",
        cancellable: false,
        updatedAt: Date.now(),
      });
      operations.set(operationId, cancelled);
      trackers.delete(operationId);
      if (
        existing.browserDownloadId !== undefined &&
        typeof chrome !== "undefined" &&
        chrome.downloads?.cancel &&
        (await ownedDownload(existing.browserDownloadId)) &&
        operations.get(operationId) === cancelled
      ) {
        void chrome.downloads
          .cancel(existing.browserDownloadId)
          .catch(() => {});
      }
      syncPolling();
      await flushPersist();
      return cancelled;
    },

    async openFile(operationId: string) {
      await ensureHydrated();
      const op = operations.get(operationId);
      if (
        op?.stage !== "completed" ||
        op.browserDownloadId === undefined ||
        typeof chrome === "undefined" ||
        typeof chrome.downloads?.open !== "function"
      ) {
        return false;
      }
      try {
        if (
          !(await ownedDownload(op.browserDownloadId)) ||
          operations.get(operationId) !== op
        )
          return false;
        chrome.downloads.open(op.browserDownloadId);
        return true;
      } catch {
        return false;
      }
    },

    async showInFolder(operationId: string) {
      await ensureHydrated();
      const op = operations.get(operationId);
      if (
        op?.stage !== "completed" ||
        op.browserDownloadId === undefined ||
        typeof chrome === "undefined" ||
        typeof chrome.downloads?.show !== "function"
      ) {
        return false;
      }
      try {
        if (
          !(await ownedDownload(op.browserDownloadId)) ||
          operations.get(operationId) !== op
        )
          return false;
        chrome.downloads.show(op.browserDownloadId);
        return true;
      } catch {
        return false;
      }
    },

    async clearCompleted() {
      await ensureHydrated();
      for (const [id, op] of operations) {
        if (isTerminalOperationStage(op.stage)) {
          operations.delete(id);
          trackers.delete(id);
          if (op.browserDownloadId !== undefined) {
            browserDownloadToOpId.delete(op.browserDownloadId);
          }
        }
      }
      await flushPersist();
      return sortedSnapshot();
    },

    dispose() {
      disposed = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      trackers.clear();
      if (typeof chrome !== "undefined" && chrome.downloads?.onChanged) {
        chrome.downloads.onChanged.removeListener(handleDownloadChanged);
      }
    },
  };
}

export { computeOperationPercent };
