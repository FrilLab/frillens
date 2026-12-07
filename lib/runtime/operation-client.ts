import {
  isActiveOperationStage,
  isTerminalOperationStage,
  type OperationKind,
  type OperationProgress,
  type OperationStage,
  type OperationUnit,
} from "../../types/operation";
import {
  OPERATION_MESSAGE_TYPE,
  OPERATIONS_STORAGE_NAMESPACE,
} from "./operation-coordinator";
import {
  mergeOperationUpdate,
  retainedOperationHistory,
  TransferRateTracker,
} from "./operation-progress";
import type { QuickSurface } from "./quick-operation";

const UPDATE_THROTTLE_MS = 200;

export interface StartOperationParams {
  id?: string | undefined;
  name: string;
  kind: OperationKind;
  stage?: OperationStage | undefined;
  tabId?: number | undefined;
  surface?: QuickSurface | undefined;
  totalBytes?: number | undefined;
  totalUnits?: number | undefined;
  unit?: OperationUnit | undefined;
  cancellable?: boolean | undefined;
  signal?: AbortSignal | undefined;
  onCancel?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
}

export interface OperationUpdatePatch {
  stage?: OperationStage | undefined;
  name?: string | undefined;
  completedBytes?: number | undefined;
  totalBytes?: number | undefined;
  completedUnits?: number | undefined;
  totalUnits?: number | undefined;
  unit?: OperationUnit | undefined;
  progress?: number | undefined;
  transferRate?: number | undefined;
  estimatedRemainingSeconds?: number | undefined;
  browserDownloadId?: number | undefined;
  cancellable?: boolean | undefined;
  retryable?: boolean | undefined;
  error?: string | undefined;
}

export type OperationsListener = (
  operations: readonly OperationProgress[],
) => void;

function sendOperationMessage<T>(
  payload: Record<string, unknown>,
): Promise<T | null> {
  if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
    return Promise.resolve(null);
  }
  return chrome.runtime
    .sendMessage({ type: OPERATION_MESSAGE_TYPE, ...payload })
    .then((res) => (res as T) ?? null)
    .catch(() => null);
}

/**
 * View-side client for the shared background OperationCoordinator.
 *
 * - Keeps Popup and Side Panel synchronized via chrome.storage.session.onChanged.
 * - Reconciles native downloads on open/reopen via the background coordinator.
 * - Propagates cancellations from any view to local AbortControllers/callbacks.
 * - Throttles progress updates to avoid excessive storage writes and renders.
 */
export class OperationClient {
  private readonly operations = new Map<string, OperationProgress>();
  private readonly localCancelHandlers = new Map<string, () => void>();
  private readonly localRetryHandlers = new Map<string, () => void>();
  private readonly trackers = new Map<string, TransferRateTracker>();
  private readonly lastSentAt = new Map<string, number>();
  private readonly signalCleanups = new Map<string, () => void>();
  private readonly pendingStarts = new Set<string>();
  private readonly listeners = new Set<OperationsListener>();
  private storageListener:
    | ((
        changes: Record<string, chrome.storage.StorageChange>,
        area: string,
      ) => void)
    | null = null;
  private disposed = false;

  constructor() {
    if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
      this.storageListener = (changes, area) => {
        if (this.disposed || area !== "session") return;
        const change = changes[OPERATIONS_STORAGE_NAMESPACE];
        if (!change || !Array.isArray(change.newValue)) return;
        this.applySnapshot(change.newValue as OperationProgress[]);
      };
      chrome.storage.onChanged.addListener(this.storageListener);
    }
  }

  subscribe(listener: OperationsListener): () => void {
    this.listeners.add(listener);
    listener(this.list());
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(): OperationProgress[] {
    return [...this.operations.values()].sort(
      (a, b) => b.startedAt - a.startedAt,
    );
  }

  get(id: string): OperationProgress | undefined {
    return this.operations.get(id);
  }

  canRetry(id: string): boolean {
    return (
      this.operations.get(id)?.retryable === true &&
      this.localRetryHandlers.has(id)
    );
  }

  releaseRetry(id: string): void {
    this.localRetryHandlers.delete(id);
  }

  async sync(): Promise<OperationProgress[]> {
    const remote = await sendOperationMessage<OperationProgress[]>({
      action: "list",
    });
    if (Array.isArray(remote)) {
      this.applySnapshot(remote);
    }
    return this.list();
  }

  start(params: StartOperationParams): OperationProgress {
    const now = Date.now();
    const id =
      params.id ??
      `op-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const op = mergeOperationUpdate(undefined, {
      id,
      name: params.name,
      kind: params.kind,
      stage: params.stage ?? "preparing",
      ...(params.tabId !== undefined ? { tabId: params.tabId } : {}),
      ...(params.surface !== undefined ? { surface: params.surface } : {}),
      ...(params.totalBytes !== undefined && params.totalBytes > 0
        ? { totalBytes: params.totalBytes }
        : {}),
      ...(params.totalUnits !== undefined && params.totalUnits > 0
        ? { completedUnits: 0, totalUnits: params.totalUnits }
        : {}),
      ...(params.unit !== undefined ? { unit: params.unit } : {}),
      startedAt: now,
      updatedAt: now,
      cancellable: params.cancellable ?? true,
    });

    this.operations.set(id, op);
    this.trackers.set(id, new TransferRateTracker());
    if (params.onCancel) {
      this.localCancelHandlers.set(id, params.onCancel);
    }
    if (params.onRetry) {
      this.localRetryHandlers.set(id, params.onRetry);
    }
    if (params.signal) {
      const signal = params.signal;
      const onAbort = () => {
        const current = this.operations.get(id);
        if (current?.cancellable && isActiveOperationStage(current.stage)) {
          this.update(
            id,
            {
              stage: "cancelled",
              cancellable: false,
              retryable: this.localRetryHandlers.has(id),
            },
            true,
          );
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.signalCleanups.set(id, () =>
        signal.removeEventListener("abort", onAbort),
      );
    }

    this.pendingStarts.add(id);
    this.lastSentAt.set(id, now);
    this.notify();
    void sendOperationMessage({ action: "upsert", operation: op }).finally(
      () => {
        this.pendingStarts.delete(id);
      },
    );
    return op;
  }

  update(
    id: string,
    patch: OperationUpdatePatch,
    force = false,
  ): OperationProgress | null {
    const existing = this.operations.get(id);
    if (!existing) return null;
    if (existing.stage === "cancelled" && patch.stage !== "cancelled") {
      return existing;
    }

    const now = Date.now();
    let transferRate = patch.transferRate;
    let estimatedRemainingSeconds = patch.estimatedRemainingSeconds;

    if (
      patch.completedBytes !== undefined &&
      transferRate === undefined &&
      isActiveOperationStage(patch.stage ?? existing.stage)
    ) {
      let tracker = this.trackers.get(id);
      if (!tracker) {
        tracker = new TransferRateTracker();
        this.trackers.set(id, tracker);
      }
      tracker.record(patch.completedBytes, now);
      transferRate = tracker.rate();
      estimatedRemainingSeconds = tracker.etaSeconds(
        patch.completedBytes,
        patch.totalBytes ?? existing.totalBytes,
      );
    }

    const merged = mergeOperationUpdate(existing, {
      ...existing,
      ...patch,
      name: patch.name ?? existing.name,
      stage: patch.stage ?? existing.stage,
      cancellable: patch.cancellable ?? existing.cancellable,
      ...(transferRate !== undefined ? { transferRate } : {}),
      ...(estimatedRemainingSeconds !== undefined
        ? { estimatedRemainingSeconds }
        : {}),
      updatedAt: now,
    });

    this.operations.set(id, merged);
    this.releaseTerminalResources(merged);

    const stageChanged = merged.stage !== existing.stage;
    const isTerminal = isTerminalOperationStage(merged.stage);
    const elapsed = now - (this.lastSentAt.get(id) ?? 0);

    if (force || stageChanged || isTerminal || elapsed >= UPDATE_THROTTLE_MS) {
      if (isTerminal) this.lastSentAt.delete(id);
      else this.lastSentAt.set(id, now);
      this.notify();
      void sendOperationMessage({ action: "upsert", operation: merged });
    }
    return merged;
  }

  async attachBrowserDownload(
    id: string,
    browserDownloadId: number,
  ): Promise<OperationProgress | null> {
    const existing = this.operations.get(id);
    if (existing) {
      const updated = mergeOperationUpdate(existing, {
        ...existing,
        browserDownloadId,
        updatedAt: Date.now(),
      });
      this.operations.set(id, updated);
      this.notify();
    }
    const result = await sendOperationMessage<OperationProgress>({
      action: "attach-browser-download",
      operationId: id,
      browserDownloadId,
    });
    if (result && !this.disposed && this.operations.has(result.id)) {
      const current = this.operations.get(result.id);
      const merged = mergeOperationUpdate(current, result);
      this.operations.set(result.id, merged);
      this.releaseTerminalResources(merged);
      this.notify();
    }
    return result ?? this.operations.get(id) ?? null;
  }

  complete(id: string, patch?: OperationUpdatePatch): OperationProgress | null {
    return this.update(
      id,
      {
        ...patch,
        stage: "completed",
        progress: 100,
        cancellable: false,
      },
      true,
    );
  }

  fail(id: string, error: string, retryable = true): OperationProgress | null {
    return this.update(
      id,
      {
        stage: "failed",
        cancellable: false,
        retryable,
        error,
      },
      true,
    );
  }

  async cancel(id: string): Promise<void> {
    if (this.operations.get(id)?.cancellable === false) return;
    const handler = this.localCancelHandlers.get(id);
    this.localCancelHandlers.delete(id);
    const existing = this.operations.get(id);
    if (existing && isActiveOperationStage(existing.stage)) {
      const cancelled = mergeOperationUpdate(existing, {
        ...existing,
        stage: "cancelled",
        cancellable: false,
        retryable: this.localRetryHandlers.has(id),
        updatedAt: Date.now(),
      });
      this.operations.set(id, cancelled);
      this.releaseTerminalResources(cancelled);
      this.notify();
    }
    handler?.();
    await sendOperationMessage({ action: "cancel", operationId: id });
  }

  retry(id: string): boolean {
    const handler = this.localRetryHandlers.get(id);
    if (!handler || !this.canRetry(id)) return false;
    handler();
    return true;
  }

  openFile(id: string): Promise<boolean> {
    return sendOperationMessage<boolean>({
      action: "open-file",
      operationId: id,
    }).then((ok) => Boolean(ok));
  }

  showInFolder(id: string): Promise<boolean> {
    return sendOperationMessage<boolean>({
      action: "show-in-folder",
      operationId: id,
    }).then((ok) => Boolean(ok));
  }

  async clearCompleted(): Promise<void> {
    for (const [id, op] of this.operations) {
      if (isTerminalOperationStage(op.stage)) {
        this.forget(id);
      }
    }
    this.notify();
    await sendOperationMessage({ action: "clear-completed" });
  }

  /**
   * Called on view unload/pagehide: marks view-owned non-native active operations
   * as interrupted/cancelled so they never remain stuck in storage.
   * Native browser downloads continue running in Chrome and stay active.
   */
  markLocalNonNativeInterrupted(): void {
    for (const [id, handler] of this.localCancelHandlers) {
      const op = this.operations.get(id);
      if (
        op &&
        isActiveOperationStage(op.stage) &&
        op.cancellable &&
        op.browserDownloadId === undefined
      ) {
        handler();
        this.update(
          id,
          {
            stage: "interrupted",
            cancellable: false,
            retryable: true,
            error: "operationInterruptedRestart",
          },
          true,
        );
      }
    }
    this.localCancelHandlers.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.markLocalNonNativeInterrupted();
    if (
      this.storageListener &&
      typeof chrome !== "undefined" &&
      chrome.storage?.onChanged
    ) {
      chrome.storage.onChanged.removeListener(this.storageListener);
      this.storageListener = null;
    }
    this.listeners.clear();
    for (const id of this.operations.keys()) this.forget(id);
    this.pendingStarts.clear();
  }

  private forget(id: string): void {
    this.operations.delete(id);
    this.localCancelHandlers.delete(id);
    this.localRetryHandlers.delete(id);
    this.trackers.delete(id);
    this.lastSentAt.delete(id);
    this.signalCleanups.get(id)?.();
    this.signalCleanups.delete(id);
    this.pendingStarts.delete(id);
  }

  private releaseTerminalResources(op: OperationProgress): void {
    if (!isTerminalOperationStage(op.stage)) return;
    this.trackers.delete(op.id);
    this.lastSentAt.delete(op.id);
    this.localCancelHandlers.delete(op.id);
    this.signalCleanups.get(op.id)?.();
    this.signalCleanups.delete(op.id);
    if (!op.retryable) this.localRetryHandlers.delete(op.id);
  }

  private applySnapshot(remote: OperationProgress[]): void {
    if (this.disposed) return;
    const nextMap = new Map<string, OperationProgress>();
    for (const op of remote) {
      const prev = this.operations.get(op.id);
      // If another view cancelled an operation we own locally, fire our local cancel handler!
      if (
        op.stage === "cancelled" &&
        prev &&
        isActiveOperationStage(prev.stage)
      ) {
        const handler = this.localCancelHandlers.get(op.id);
        this.localCancelHandlers.delete(op.id);
        handler?.();
      }
      const current = this.operations.get(op.id);
      const merged =
        current &&
        current.updatedAt > op.updatedAt &&
        isActiveOperationStage(op.stage)
          ? current
          : mergeOperationUpdate(current, op);
      if (merged.stage === "cancelled" && this.localRetryHandlers.has(op.id)) {
        merged.retryable = true;
      }
      nextMap.set(op.id, merged);
      this.releaseTerminalResources(merged);
    }
    // A storage snapshot can arrive before a newly started local job is
    // acknowledged. Do not drop its callbacks or abort listener.
    for (const [id, op] of this.operations) {
      if (nextMap.has(id)) continue;
      if (
        this.pendingStarts.has(id) ||
        (isActiveOperationStage(op.stage) && this.localCancelHandlers.has(id))
      ) {
        nextMap.set(id, op);
      } else {
        this.forget(id);
      }
    }
    for (const [id, op] of nextMap) this.operations.set(id, op);
    this.notify();
  }

  private notify(): void {
    const snapshot = retainedOperationHistory(this.list());
    const keep = new Set(snapshot.map((op) => op.id));
    for (const id of this.operations.keys()) {
      if (!keep.has(id)) this.forget(id);
    }
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
