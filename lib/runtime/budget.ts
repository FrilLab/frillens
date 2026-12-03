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
  /** Maximum GLB/glTF model payload bytes. */
  maxModelBytes: 16 * 1024 * 1024,
} as const;

export type BudgetResourceKind =
  | "original"
  | "derived"
  | "shader"
  | "model"
  | "texture";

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
  retainedBytes: number;
  pendingBytes: number;
  inFlightReads: number;
  entries: number;
}

/**
 * Enforces session-wide memory and concurrency budgets across retained cached
 * blobs, derived variants, shader sources, and in-flight read reservations.
 */
export class SessionResourceBudget {
  private readonly maxCacheBytes: number;
  private readonly maxPendingBytes: number;
  private readonly maxConcurrentReads: number;
  private readonly cache = new Map<string, CacheRecord>();
  private readonly pending = new Map<string, number>();
  private retainedBytes = 0;
  private pendingBytes = 0;

  constructor(options?: {
    maxCacheBytes?: number;
    maxPendingBytes?: number;
    maxConcurrentReads?: number;
  }) {
    this.maxCacheBytes =
      options?.maxCacheBytes ?? SESSION_BUDGETS.maxSessionCacheBytes;
    this.maxPendingBytes =
      options?.maxPendingBytes ?? SESSION_BUDGETS.maxPendingReadBytes;
    this.maxConcurrentReads =
      options?.maxConcurrentReads ?? SESSION_BUDGETS.maxConcurrentReads;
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
    this.pending.set(key, safeBytes);
    this.pendingBytes += safeBytes;
    let released = false;
    return {
      key,
      bytes: safeBytes,
      release: () => {
        if (released) return;
        released = true;
        const held = this.pending.get(key);
        if (held !== undefined) {
          this.pending.delete(key);
          this.pendingBytes = Math.max(0, this.pendingBytes - held);
        }
      },
    };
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
    this.retainedBytes = 0;
    this.pendingBytes = 0;
  }

  snapshot(): BudgetSnapshot {
    return {
      retainedBytes: this.retainedBytes,
      pendingBytes: this.pendingBytes,
      inFlightReads: this.pending.size,
      entries: this.cache.size,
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
