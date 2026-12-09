import { MAX_ASSET_BYTES, MAX_MEDIA_BYTES } from "../assets/resource";

export const SESSION_BUDGETS = {
  /** Maximum total retained cached asset/derived/shader bytes per session. */
  maxSessionCacheBytes: 32 * 1024 * 1024,
  /** Maximum aggregate bytes reserved concurrently by in-flight reads. */
  maxPendingReadBytes: 16 * 1024 * 1024,
  /** Maximum concurrent network/blob body reads in a session. */
  maxConcurrentReads: 4,
  /** Maximum decoded raster pixel count (width * height). */
  maxDecodedPixels: 40_000_000,
  /** Maximum single axis dimension for raster images. */
  maxRasterDimension: 16_384,
  /** Maximum shader source bytes per item. */
  maxShaderBytes: 256 * 1024,
  /** Maximum total shader source bytes retained per session. */
  maxShaderTotalBytes: 2 * 1024 * 1024,
  /** Maximum GLB/glTF complete-buffer payload bytes. */
  maxModelBytes: 16 * 1024 * 1024,
  /** Maximum estimated GPU texture + render-target budget per session. */
  maxEstimatedGpuBytes: 128 * 1024 * 1024,
} as const;

export type BudgetResourceKind =
  | "original"
  | "derived"
  | "shader"
  | "model"
  | "texture"
  | "worker_wasm"
  | "decoder_temp"
  | "decoded_raster"
  | "geometry"
  | "derived_preview";

export type EstimatedGpuResourceKind = "gpu_texture" | "gpu_render_target";

interface CacheRecord {
  bytes: number;
  kind: BudgetResourceKind;
  pinned?: boolean;
  onEvict?: () => void;
}

export interface BudgetReservation {
  readonly key: string;
  readonly bytes: number;
  release: () => void;
}

export interface BudgetSnapshot {
  /** Tracked retained JS/blob/derived bytes in session cache. */
  retainedBytes: number;
  /** Tracked in-flight read and temporary processing reservations. */
  pendingBytes: number;
  inFlightReads: number;
  entries: number;
  /** Tracked retained bytes broken down by resource category. */
  retainedByKind: Partial<Record<BudgetResourceKind, number>>;
  /** Estimated GPU memory (textures & render targets), distinct from tracked JS/WASM heap. */
  estimatedGpuTextureBytes: number;
  estimatedGpuRenderTargetBytes: number;
}

/**
 * Enforces session-wide memory and concurrency budgets across retained cached
 * blobs, derived variants, shader sources, temporary decoder/worker buffers,
 * in-flight read reservations, and separate estimated GPU allocations.
 */
export class SessionResourceBudget {
  private readonly maxCacheBytes: number;
  private readonly maxPendingBytes: number;
  private readonly maxConcurrentReads: number;
  private readonly maxEstimatedGpuBytes: number;
  private readonly cache = new Map<string, CacheRecord>();
  private readonly pending = new Map<string, { bytes: number }>();
  private readonly gpuEstimates = new Map<
    string,
    { kind: EstimatedGpuResourceKind; bytes: number }
  >();
  private readonly activeWork = new Map<string, Promise<unknown>>();
  private retainedBytes = 0;
  private pendingBytes = 0;
  private estimatedGpuTextureBytes = 0;
  private estimatedGpuRenderTargetBytes = 0;

  constructor(options?: {
    maxCacheBytes?: number;
    maxPendingBytes?: number;
    maxConcurrentReads?: number;
    maxEstimatedGpuBytes?: number;
  }) {
    this.maxCacheBytes =
      options?.maxCacheBytes ?? SESSION_BUDGETS.maxSessionCacheBytes;
    this.maxPendingBytes =
      options?.maxPendingBytes ?? SESSION_BUDGETS.maxPendingReadBytes;
    this.maxConcurrentReads =
      options?.maxConcurrentReads ?? SESSION_BUDGETS.maxConcurrentReads;
    this.maxEstimatedGpuBytes =
      options?.maxEstimatedGpuBytes ?? SESSION_BUDGETS.maxEstimatedGpuBytes;
  }

  private evictOldest(neededBytes: number, excludeKey?: string): boolean {
    if (
      this.retainedBytes + this.pendingBytes + neededBytes <=
      this.maxCacheBytes
    ) {
      return true;
    }
    for (const [key, entry] of this.cache) {
      if (key === excludeKey || entry.pinned) continue;
      this.cache.delete(key);
      this.retainedBytes -= entry.bytes;
      try {
        entry.onEvict?.();
      } catch {}
      if (
        this.retainedBytes + this.pendingBytes + neededBytes <=
        this.maxCacheBytes
      ) {
        return true;
      }
    }
    return (
      this.retainedBytes + this.pendingBytes + neededBytes <= this.maxCacheBytes
    );
  }

  /**
   * Reserves budget before starting an async read so concurrent operations
   * cannot individually pass limits while collectively exceeding the session cap.
   */
  reserveRead(
    key: string,
    estimatedBytes: number = MAX_ASSET_BYTES,
  ): BudgetReservation | null {
    if (!Number.isFinite(estimatedBytes)) return null;
    const safeBytes = Math.max(0, Math.trunc(estimatedBytes));
    if (safeBytes > this.maxPendingBytes || safeBytes > this.maxCacheBytes) {
      return null;
    }
    if (this.pending.has(key)) {
      return null;
    }
    if (this.pending.size >= this.maxConcurrentReads) {
      return null;
    }
    if (this.pendingBytes + safeBytes > this.maxPendingBytes) {
      return null;
    }
    if (!this.evictOldest(safeBytes, key)) {
      return null;
    }
    const entry = { bytes: safeBytes };
    this.pending.set(key, entry);
    this.pendingBytes += safeBytes;
    let released = false;
    return {
      key,
      bytes: safeBytes,
      release: () => {
        if (released) return;
        released = true;
        const held = this.pending.get(key);
        if (held === entry) {
          this.pending.delete(key);
          this.pendingBytes = Math.max(0, this.pendingBytes - held.bytes);
        }
      },
    };
  }

  /**
   * Tracks estimated GPU texture or render-target memory separately from
   * tracked JS/WASM heap budgets. These are logical estimates, not exact
   * driver/VRAM measurements.
   */
  reserveGpuEstimate(
    key: string,
    kind: EstimatedGpuResourceKind,
    estimatedBytes: number,
  ): BudgetReservation | null {
    if (!Number.isFinite(estimatedBytes)) return null;
    const safeBytes = Math.max(0, Math.trunc(estimatedBytes));
    const currentGpu =
      this.estimatedGpuTextureBytes + this.estimatedGpuRenderTargetBytes;
    const prev = this.gpuEstimates.get(key);
    const nextTotal = currentGpu - (prev?.bytes ?? 0) + safeBytes;
    if (nextTotal > this.maxEstimatedGpuBytes) {
      return null;
    }
    if (prev) {
      if (prev.kind === "gpu_texture") {
        this.estimatedGpuTextureBytes = Math.max(
          0,
          this.estimatedGpuTextureBytes - prev.bytes,
        );
      } else {
        this.estimatedGpuRenderTargetBytes = Math.max(
          0,
          this.estimatedGpuRenderTargetBytes - prev.bytes,
        );
      }
    }
    const entry = { kind, bytes: safeBytes };
    this.gpuEstimates.set(key, entry);
    if (kind === "gpu_texture") {
      this.estimatedGpuTextureBytes += safeBytes;
    } else {
      this.estimatedGpuRenderTargetBytes += safeBytes;
    }
    let released = false;
    return {
      key,
      bytes: safeBytes,
      release: () => {
        if (released) return;
        released = true;
        const held = this.gpuEstimates.get(key);
        if (held !== entry) return;
        this.gpuEstimates.delete(key);
        if (held.kind === "gpu_texture") {
          this.estimatedGpuTextureBytes = Math.max(
            0,
            this.estimatedGpuTextureBytes - held.bytes,
          );
        } else {
          this.estimatedGpuRenderTargetBytes = Math.max(
            0,
            this.estimatedGpuRenderTargetBytes - held.bytes,
          );
        }
      },
    };
  }

  /**
   * Deduplicates concurrent operations for the same revision key (e.g.
   * `validate:assetId:rev`). Cleans up only after the work settles.
   */
  deduplicateWork<T>(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.activeWork.get(key);
    if (existing) {
      return existing as Promise<T>;
    }
    const promise = start().finally(() => {
      if (this.activeWork.get(key) === promise) {
        this.activeWork.delete(key);
      }
    });
    this.activeWork.set(key, promise);
    return promise;
  }

  hasActiveWork(key: string): boolean {
    return this.activeWork.has(key);
  }

  availableGpuEstimateBytes(): number {
    return Math.max(
      0,
      this.maxEstimatedGpuBytes -
        this.estimatedGpuTextureBytes -
        this.estimatedGpuRenderTargetBytes,
    );
  }

  /**
   * Accounts retained bytes in LRU order, evicting oldest non-pinned entries
   * when needed. Returns false if the item alone exceeds the budget.
   */
  commit(
    key: string,
    bytes: number,
    kind: BudgetResourceKind,
    options?: { pinned?: boolean; onEvict?: () => void },
  ): boolean {
    if (!Number.isFinite(bytes)) return false;
    const safeBytes = Math.max(0, Math.trunc(bytes));
    if (safeBytes > this.maxCacheBytes) return false;
    const prev = this.cache.get(key);
    if (prev) {
      this.cache.delete(key);
      this.retainedBytes -= prev.bytes;
    }
    if (!this.evictOldest(safeBytes, key)) {
      if (prev) {
        this.cache.set(key, prev);
        this.retainedBytes += prev.bytes;
      }
      return false;
    }
    this.cache.set(key, {
      bytes: safeBytes,
      kind,
      ...(options?.pinned !== undefined ? { pinned: options.pinned } : {}),
      ...(options?.onEvict ? { onEvict: options.onEvict } : {}),
    });
    this.retainedBytes += safeBytes;
    return true;
  }

  touch(key: string): void {
    const existing = this.cache.get(key);
    if (!existing) return;
    this.cache.delete(key);
    this.cache.set(key, existing);
  }

  evict(key: string): void {
    const existing = this.cache.get(key);
    if (!existing) return;
    this.cache.delete(key);
    this.retainedBytes = Math.max(0, this.retainedBytes - existing.bytes);
    try {
      existing.onEvict?.();
    } catch {}
  }

  clear(): void {
    for (const entry of this.cache.values()) {
      try {
        entry.onEvict?.();
      } catch {}
    }
    this.cache.clear();
    this.pending.clear();
    this.gpuEstimates.clear();
    this.activeWork.clear();
    this.retainedBytes = 0;
    this.pendingBytes = 0;
    this.estimatedGpuTextureBytes = 0;
    this.estimatedGpuRenderTargetBytes = 0;
  }

  snapshot(): BudgetSnapshot {
    const retainedByKind: Partial<Record<BudgetResourceKind, number>> = {};
    for (const entry of this.cache.values()) {
      retainedByKind[entry.kind] =
        (retainedByKind[entry.kind] ?? 0) + entry.bytes;
    }
    return {
      retainedBytes: this.retainedBytes,
      pendingBytes: this.pendingBytes,
      inFlightReads: this.pending.size,
      entries: this.cache.size,
      retainedByKind,
      estimatedGpuTextureBytes: this.estimatedGpuTextureBytes,
      estimatedGpuRenderTargetBytes: this.estimatedGpuRenderTargetBytes,
    };
  }
}

/**
 * Strips credentials, query parameters, and fragments from a URL before it is
 * stored in diagnostics or error messages.
 */
export function sanitizeUrlForDiagnostics(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol)) {
      return `${url.protocol}//[redacted]`;
    }
    return `${url.origin}${url.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

/** Asset sessions need room for one full media reservation and cache commit.
 * Other inspector sessions retain their original smaller budgets. These are
 * accounted payload limits, not a guarantee of total browser heap usage.
 */
export function createAssetSessionBudget(): SessionResourceBudget {
  return new SessionResourceBudget({
    maxCacheBytes: MAX_MEDIA_BYTES * 2,
    maxPendingBytes: MAX_MEDIA_BYTES,
  });
}
