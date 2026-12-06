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
  urlPolicy?: UrlPolicyOptions | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: SegmentFetchProgress) => void) | undefined;
}

export async function fetchSegmentBytes(
  url: string,
  byteRange?: ByteRange,
  options?: {
    maxRetries?: number | undefined;
    baseBackoffMs?: number | undefined;
    timeoutMs?: number | undefined;
    urlPolicy?: UrlPolicyOptions | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<Uint8Array> {
  const checked = validateMediaUrl(url, options?.urlPolicy);
  if (!checked.ok) throw checked.error;

  const maxRetries = options?.maxRetries ?? 3;
  const baseBackoffMs = options?.baseBackoffMs ?? 400;
  const timeoutMs = options?.timeoutMs ?? 30_000;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    options?.signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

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
        throw createVideoError("PERMISSION_DENIED", `http_${response.status}`);
      }
      if (response.status === 404 || response.status === 410) {
        throw createVideoError(
          response.status === 410 ? "SOURCE_EXPIRED" : "SEGMENT_MISSING",
          `http_${response.status}`,
        );
      }
      if (!response.ok && response.status !== 206) {
        throw createVideoError(
          "NETWORK_ERROR",
          `http_${response.status}`,
          response.status >= 500 || response.status === 429,
        );
      }

      const buf = new Uint8Array(await response.arrayBuffer());
      // If a server ignored Range and returned 200, slice exact requested bytes
      if (byteRange && response.status === 200) {
        return buf.subarray(
          byteRange.start,
          Math.min(buf.byteLength, byteRange.end + 1),
        );
      }
      return buf;
    } catch (err) {
      lastError = err;
      if (options?.signal?.aborted) throw err;
      // Non-recoverable policy/permission errors do not retry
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
          const t = setTimeout(resolve, delay);
          const abortHandler = () => {
            clearTimeout(t);
            reject(options?.signal?.reason ?? new Error("aborted"));
          };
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
 * Fetches segments with bounded concurrency while delivering them strictly
 * in sequence order so in-memory buffers never grow proportional to video length.
 */
export async function fetchSegmentsOrdered(
  segments: readonly MediaSegmentRef[],
  onSegment: (segment: MediaSegmentRef, bytes: Uint8Array) => Promise<void>,
  options: SegmentFetcherOptions = {},
): Promise<{ downloadedBytes: number; completedSegments: number }> {
  const concurrency = Math.max(
    1,
    Math.min(
      options.concurrency ?? DEFAULT_VIDEO_BUDGET.maxConcurrentSegmentFetches,
      DEFAULT_VIDEO_BUDGET.maxConcurrentSegmentFetches,
    ),
  );
  const total = segments.length;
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

  // Sliding window of size `concurrency` to guarantee O(concurrency) memory
  for (let start = 0; start < uniqueSegments.length; start += concurrency) {
    options.signal?.throwIfAborted();
    const batch = uniqueSegments.slice(start, start + concurrency);
    const fetched = await Promise.all(
      batch.map(async (seg) => {
        const bytes = await fetchSegmentBytes(seg.url, seg.byteRange, {
          maxRetries: options.maxRetries,
          baseBackoffMs: options.baseBackoffMs,
          timeoutMs: options.timeoutMs,
          urlPolicy: options.urlPolicy,
          signal: options.signal,
        });
        return { seg, bytes };
      }),
    );

    // Deliver strictly in order and release each buffer immediately after consumption
    for (const item of fetched) {
      options.signal?.throwIfAborted();
      await onSegment(item.seg, item.bytes);
      downloadedBytes += item.bytes.byteLength;
      completedSegments++;
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      const rate = Math.round(downloadedBytes / elapsedSec);
      const remainingSegs = Math.max(0, total - completedSegments);
      const avgSecPerSeg = elapsedSec / completedSegments;
      options.onProgress?.({
        completedSegments,
        totalSegments: total,
        downloadedBytes,
        transferRateBytesPerSec: rate,
        estimatedRemainingSeconds:
          remainingSegs > 0 ? Math.round(remainingSegs * avgSecPerSeg) : 0,
      });
    }
  }

  return { downloadedBytes, completedSegments };
}
