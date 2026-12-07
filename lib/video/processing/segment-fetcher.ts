import type { ByteRange, MediaSegmentRef } from "../../../types/video";
import {
  createVideoError,
  DEFAULT_VIDEO_BUDGET,
  type UrlPolicyOptions,
  validateMediaUrl,
} from "../security/media-policy";

export interface SegmentFetchProgress {
  completedSegments: number;
  totalSegments: number;
  downloadedBytes: number;
  transferRateBytesPerSec: number;
  estimatedRemainingSeconds?: number;
}

export interface SegmentFetcherOptions {
  concurrency?: number | undefined;
  maxRetries?: number | undefined;
  baseBackoffMs?: number | undefined;
  timeoutMs?: number | undefined;
  maxSegmentBytes?: number | undefined;
  maxInFlightBytes?: number | undefined;
  urlPolicy?: UrlPolicyOptions | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: SegmentFetchProgress) => void) | undefined;
}

interface ParsedContentRange {
  start: number;
  end: number;
  total: number | null;
}

class BatchBudgetExceededError extends Error {
  readonly isBatchBudgetExceeded = true;
  constructor() {
    super("batch_budget_exceeded");
    this.name = "BatchBudgetExceededError";
  }
}

class InFlightByteBudget {
  private reserved = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly parent?: InFlightByteBudget,
  ) {}

  tryReserve(bytes: number): boolean {
    if (bytes <= 0) return true;
    if (this.reserved + bytes > this.maxBytes) return false;
    if (this.parent && !this.parent.tryReserve(bytes)) return false;
    this.reserved += bytes;
    return true;
  }

  release(bytes: number): void {
    if (bytes <= 0) return;
    const actual = Math.min(this.reserved, bytes);
    this.reserved -= actual;
    this.parent?.release(actual);
  }

  getReserved(): number {
    return this.reserved;
  }
}

/** Shared across concurrent video jobs so parallel downloads cannot multiply working memory. */
const GLOBAL_VIDEO_IN_FLIGHT_BUDGET = new InFlightByteBudget(
  DEFAULT_VIDEO_BUDGET.maxInMemoryBufferBytes,
);

// Only direct acquisition views created here own their complete backing
// allocation. A Worker can transfer that allocation even for a short prefix.
const ownedSegmentViews = new WeakSet<Uint8Array>();

export function hasOwnedSegmentBacking(bytes: Uint8Array): boolean {
  return ownedSegmentViews.has(bytes);
}

// A batch owns acquisition capacity until its ordered consumer settles. Queue
// other jobs instead of treating temporary contention as an invalid segment.
let batchActive = false;
const batchWaiters: Array<() => void> = [];

function acquireBatchTurn(signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      batchActive = true;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        const next = batchWaiters.shift();
        if (next) next();
        else batchActive = false;
      });
    };
    const onAbort = () => {
      const index = batchWaiters.indexOf(grant);
      if (index !== -1) batchWaiters.splice(index, 1);
      reject(signal?.reason ?? new Error("aborted"));
    };
    if (batchActive) {
      batchWaiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    } else {
      grant();
    }
  });
}

function isBatchBudgetError(err: unknown): err is BatchBudgetExceededError {
  return (
    err instanceof BatchBudgetExceededError ||
    (typeof err === "object" &&
      err !== null &&
      "isBatchBudgetExceeded" in err &&
      (err as { isBatchBudgetExceeded?: unknown }).isBatchBudgetExceeded ===
        true)
  );
}

function validateByteRange(byteRange: ByteRange, maxBytes: number): number {
  if (
    !Number.isSafeInteger(byteRange.start) ||
    !Number.isSafeInteger(byteRange.end) ||
    byteRange.start < 0 ||
    byteRange.end < byteRange.start
  ) {
    throw createVideoError("INVALID_MEDIA", "invalid_byte_range");
  }
  const length = byteRange.end - byteRange.start + 1;
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes) {
    throw createVideoError(
      "STORAGE_QUOTA_EXCEEDED",
      "segment_range_budget_exceeded",
    );
  }
  return length;
}

function parseContentRange(header: string | null): ParsedContentRange | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    (total !== null && (!Number.isSafeInteger(total) || end >= total))
  ) {
    return null;
  }
  return { start, end, total };
}

async function readBoundedStream(
  response: Response,
  maxBytes: number,
  byteRange?: { start: number; end: number; fallbackFrom200: boolean },
  sharedBudget?: InFlightByteBudget,
  directBuffer = false,
): Promise<Uint8Array> {
  let ownReserved = 0;
  const reserveOrThrow = (delta: number) => {
    if (!sharedBudget || delta <= 0) return;
    if (!sharedBudget.tryReserve(delta)) {
      throw new BatchBudgetExceededError();
    }
    ownReserved += delta;
  };
  const releaseOwn = () => {
    if (sharedBudget && ownReserved > 0) {
      sharedBudget.release(ownReserved);
      ownReserved = 0;
    }
  };

  try {
    if (byteRange?.fallbackFrom200) {
      const endExclusive = byteRange.end + 1;
      if (endExclusive > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw createVideoError(
          "STORAGE_QUOTA_EXCEEDED",
          "range_ignored_budget_exceeded",
        );
      }
      const expectedLen = endExclusive - byteRange.start;
      if (!response.body) {
        throw createVideoError("INVALID_MEDIA", "segment_body_unavailable");
      }
      try {
        reserveOrThrow(expectedLen);
      } catch (err) {
        await response.body.cancel().catch(() => {});
        throw err;
      }
      const reader = response.body.getReader();
      const out = new Uint8Array(expectedLen);
      let streamPos = 0;
      let outPos = 0;
      try {
        while (outPos < expectedLen) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunkStart = streamPos;
          const chunkEnd = streamPos + value.byteLength;
          streamPos = chunkEnd;
          if (chunkEnd <= byteRange.start) continue;
          const copyFrom = Math.max(0, byteRange.start - chunkStart);
          const copyTo = Math.min(value.byteLength, endExclusive - chunkStart);
          if (copyTo > copyFrom) {
            out.set(value.subarray(copyFrom, copyTo), outPos);
            outPos += copyTo - copyFrom;
          }
          if (outPos >= expectedLen) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (outPos < expectedLen) {
        throw createVideoError("INVALID_MEDIA", "truncated_range_response");
      }
      return out;
    }

    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > 0 && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw createVideoError(
        "STORAGE_QUOTA_EXCEEDED",
        "segment_budget_exceeded",
      );
    }

    if (!response.body) {
      throw createVideoError("INVALID_MEDIA", "segment_body_unavailable");
    }

    // On a single-segment retry, acquire directly into one bounded allocation.
    // An unknown-length response can use the full input budget without needing
    // a second equally large compaction buffer.
    if (directBuffer) {
      try {
        reserveOrThrow(maxBytes);
      } catch (err) {
        await response.body.cancel().catch(() => {});
        throw err;
      }
      const out = new Uint8Array(maxBytes);
      const reader = response.body.getReader();
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > maxBytes - total) {
            await reader.cancel().catch(() => {});
            throw createVideoError(
              "STORAGE_QUOTA_EXCEEDED",
              "segment_budget_exceeded",
            );
          }
          out.set(value, total);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      // Retain the full backing allocation until batch cleanup, even when
      // only a prefix contains useful bytes.
      const view = out.subarray(0, total);
      ownedSegmentViews.add(view);
      return view;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw createVideoError(
            "STORAGE_QUOTA_EXCEEDED",
            "segment_budget_exceeded",
          );
        }
        try {
          reserveOrThrow(value.byteLength);
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    // Zero-copy fast path: single chunk owning its full ArrayBuffer avoids any extra allocation.
    if (chunks.length === 1) {
      const only = chunks[0];
      if (
        only &&
        only.byteOffset === 0 &&
        only.byteLength === only.buffer.byteLength
      ) {
        return only;
      }
    }

    // Account for the transient contiguous compaction buffer alongside chunks
    // while copying, then immediately release the chunks' share.
    reserveOrThrow(total);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    chunks.length = 0;
    if (sharedBudget && total > 0) {
      sharedBudget.release(total);
      ownReserved = Math.max(0, ownReserved - total);
    }
    return out;
  } catch (err) {
    releaseOwn();
    throw err;
  }
}

export async function fetchSegmentBytes(
  url: string,
  byteRange?: ByteRange,
  options?: {
    maxRetries?: number | undefined;
    baseBackoffMs?: number | undefined;
    timeoutMs?: number | undefined;
    maxSegmentBytes?: number | undefined;
    urlPolicy?: UrlPolicyOptions | undefined;
    signal?: AbortSignal | undefined;
    /** Internal shared byte budget used by fetchSegmentsOrdered. */
    _sharedBudget?: InFlightByteBudget | undefined;
    _directBuffer?: boolean | undefined;
  },
): Promise<Uint8Array> {
  const checked = validateMediaUrl(url, options?.urlPolicy);
  if (!checked.ok) throw checked.error;

  const maxSegmentBytes =
    options?.maxSegmentBytes ?? DEFAULT_VIDEO_BUDGET.maxInMemoryBufferBytes;
  const expectedRangeLength = byteRange
    ? validateByteRange(byteRange, maxSegmentBytes)
    : null;

  const maxRetries = options?.maxRetries ?? 3;
  const baseBackoffMs = options?.baseBackoffMs ?? 400;
  const timeoutMs = options?.timeoutMs ?? 30_000;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    options?.signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort(options?.signal?.reason);
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () =>
        controller.abort(
          createVideoError("REQUEST_TIMEOUT", "segment_timeout", true),
        ),
      timeoutMs,
    );

    try {
      const headers: Record<string, string> = {};
      if (byteRange) {
        headers.Range = `bytes=${byteRange.start}-${byteRange.end}`;
      }
      const response = await fetch(checked.url.href, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers,
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw createVideoError("PERMISSION_DENIED", `http_${response.status}`);
      }
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel().catch(() => {});
        throw createVideoError(
          response.status === 410 ? "SOURCE_EXPIRED" : "SEGMENT_MISSING",
          `http_${response.status}`,
        );
      }
      if (!response.ok && response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw createVideoError(
          "NETWORK_ERROR",
          `http_${response.status}`,
          response.status >= 500 || response.status === 429,
        );
      }

      if (byteRange && response.status === 206) {
        const rangeHeader = parseContentRange(
          response.headers.get("content-range"),
        );
        if (
          !rangeHeader ||
          rangeHeader.start !== byteRange.start ||
          rangeHeader.end !== byteRange.end
        ) {
          await response.body?.cancel().catch(() => {});
          throw createVideoError("INVALID_MEDIA", "invalid_content_range");
        }
        const bytes = await readBoundedStream(
          response,
          expectedRangeLength ?? maxSegmentBytes,
          undefined,
          options?._sharedBudget,
          options?._directBuffer,
        );
        if (
          expectedRangeLength !== null &&
          bytes.byteLength !== expectedRangeLength
        ) {
          options?._sharedBudget?.release(bytes.byteLength);
          throw createVideoError("INVALID_MEDIA", "truncated_range_response");
        }
        return bytes;
      }

      if (byteRange && response.status === 200) {
        return await readBoundedStream(
          response,
          maxSegmentBytes,
          {
            start: byteRange.start,
            end: byteRange.end,
            fallbackFrom200: true,
          },
          options?._sharedBudget,
        );
      }

      return await readBoundedStream(
        response,
        maxSegmentBytes,
        undefined,
        options?._sharedBudget,
        options?._directBuffer,
      );
    } catch (err) {
      lastError = err;
      if (options?.signal?.aborted) throw err;
      // Batch-budget contention must immediately surface to fetchSegmentsOrdered
      // so concurrency can adapt downward rather than burning segment retries.
      if (isBatchBudgetError(err)) throw err;
      if (
        typeof err === "object" &&
        err !== null &&
        "recoverable" in err &&
        (err as { recoverable: boolean }).recoverable === false
      ) {
        throw err;
      }
      if (attempt < maxRetries) {
        const delay = baseBackoffMs * 2 ** attempt;
        await new Promise<void>((resolve, reject) => {
          const abortHandler = () => {
            clearTimeout(t);
            reject(options?.signal?.reason ?? new Error("aborted"));
          };
          const t = setTimeout(() => {
            options?.signal?.removeEventListener("abort", abortHandler);
            resolve();
          }, delay);
          options?.signal?.addEventListener("abort", abortHandler, {
            once: true,
          });
        });
      }
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    }
  }

  throw lastError ?? createVideoError("NETWORK_ERROR", "segment_fetch_failed");
}

/**
 * Fetches segments with adaptive concurrency and a shared in-flight byte
 * reservation pool so individually manageable segments (up to maxSegmentBytes)
 * succeed by reducing concurrency instead of failing against a static
 * per-concurrency-slot fraction.
 */
export async function fetchSegmentsOrdered(
  segments: readonly MediaSegmentRef[],
  onSegment: (segment: MediaSegmentRef, bytes: Uint8Array) => Promise<void>,
  options: SegmentFetcherOptions = {},
): Promise<{ downloadedBytes: number; completedSegments: number }> {
  const maxConcurrency = Math.max(
    1,
    Math.min(
      options.concurrency ?? DEFAULT_VIDEO_BUDGET.maxConcurrentSegmentFetches,
      DEFAULT_VIDEO_BUDGET.maxConcurrentSegmentFetches,
    ),
  );
  const maxInFlightBytes = Math.min(
    options.maxInFlightBytes ?? DEFAULT_VIDEO_BUDGET.maxInMemoryBufferBytes,
    DEFAULT_VIDEO_BUDGET.maxInMemoryBufferBytes,
  );
  const maxSegmentBytes = Math.min(
    options.maxSegmentBytes ?? maxInFlightBytes,
    maxInFlightBytes,
  );
  const startedAt = Date.now();
  let downloadedBytes = 0;
  let completedSegments = 0;

  // Deduplicate identical (sequenceNumber + url + byteRange) entries
  const seen = new Set<string>();
  const uniqueSegments: MediaSegmentRef[] = [];
  for (const seg of segments) {
    const key = `${seg.sequenceNumber}|${seg.url}|${seg.byteRange ? `${seg.byteRange.start}-${seg.byteRange.end}` : ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueSegments.push(seg);
    }
  }

  const total = uniqueSegments.length;
  let effectiveConcurrency = maxConcurrency;
  let directBuffer = false;
  let index = 0;

  while (index < uniqueSegments.length) {
    options.signal?.throwIfAborted();
    const batch = uniqueSegments.slice(index, index + effectiveConcurrency);
    const sharedBudget = new InFlightByteBudget(
      maxInFlightBytes,
      GLOBAL_VIDEO_IN_FLIGHT_BUDGET,
    );

    const releaseTurn = await acquireBatchTurn(options.signal);
    const batchController = new AbortController();
    const onParentAbort = () => batchController.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onParentAbort, { once: true });

    let batchBudgetExhausted = false;
    let firstFatalError: unknown = null;
    const completedItems: Array<{
      slot: number;
      seg: MediaSegmentRef;
      bytes: Uint8Array;
    }> = [];

    try {
      options.signal?.throwIfAborted();
      const settled = await Promise.allSettled(
        batch.map(async (seg, slot) => {
          try {
            const bytes = await fetchSegmentBytes(seg.url, seg.byteRange, {
              maxRetries: options.maxRetries,
              baseBackoffMs: options.baseBackoffMs,
              timeoutMs: options.timeoutMs,
              maxSegmentBytes,
              urlPolicy: options.urlPolicy,
              signal: batchController.signal,
              _sharedBudget: sharedBudget,
              _directBuffer: directBuffer,
            });
            completedItems.push({ slot, seg, bytes });
          } catch (err) {
            if (isBatchBudgetError(err)) {
              batchBudgetExhausted = true;
            } else if (!batchController.signal.aborted && !firstFatalError) {
              firstFatalError = err;
            }
            batchController.abort(err);
            throw err;
          }
        }),
      );

      // A terminal error must not be hidden by simultaneous budget contention.
      if (firstFatalError) throw firstFatalError;

      if (batchBudgetExhausted && effectiveConcurrency > 1) {
        effectiveConcurrency = Math.max(
          1,
          Math.floor(effectiveConcurrency / 2),
        );
        continue;
      }
      if (batchBudgetExhausted && !directBuffer) {
        directBuffer = true;
        continue;
      }

      const rejected = settled.find((r) => r.status === "rejected");
      if (rejected && rejected.status === "rejected") {
        if (isBatchBudgetError(rejected.reason)) {
          throw createVideoError(
            "STORAGE_QUOTA_EXCEEDED",
            "segment_working_memory_exceeded",
          );
        }
        throw rejected.reason;
      }

      index += batch.length;
      completedItems.sort((a, b) => a.slot - b.slot);

      if (
        sharedBudget.getReserved() > maxInFlightBytes / 2 &&
        effectiveConcurrency > 1
      ) {
        effectiveConcurrency = Math.max(
          1,
          Math.floor(effectiveConcurrency / 2),
        );
      }

      // Capture byteLength before ownership transfer. Retain all reservations
      // until the batch finishes, including any larger direct-buffer backing.
      for (const item of completedItems) {
        options.signal?.throwIfAborted();
        const segByteLength = item.bytes.byteLength;
        await onSegment(item.seg, item.bytes);
        downloadedBytes += segByteLength;
        completedSegments++;
        const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
        const rate = Math.round(downloadedBytes / elapsedSec);
        const remainingSegs = total - completedSegments;
        const eta =
          completedSegments > 0 && remainingSegs > 0
            ? Math.round((remainingSegs * elapsedSec) / completedSegments)
            : 0;
        options.onProgress?.({
          completedSegments,
          totalSegments: total,
          downloadedBytes,
          transferRateBytesPerSec: rate,
          estimatedRemainingSeconds: eta,
        });
      }
      directBuffer = false;
    } finally {
      options.signal?.removeEventListener("abort", onParentAbort);
      completedItems.length = 0;
      sharedBudget.release(sharedBudget.getReserved());
      releaseTurn();
    }
  }

  return { downloadedBytes, completedSegments };
}
