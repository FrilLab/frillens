import type { ByteRange } from "../../../../types/video";
import {
  createVideoError,
  type UrlPolicyOptions,
  validateMediaUrl,
} from "../../security/media-policy";

export interface ProgressiveProbeResult {
  finalUrl: string;
  contentType?: string | undefined;
  contentLength?: number | undefined;
  acceptsRanges: boolean;
  contentDisposition?: string | undefined;
}

/**
 * Performs a bounded credentialless HEAD probe to inspect progressive media headers
 * without downloading the full response body.
 */
export async function probeProgressiveMedia(
  url: string,
  signal?: AbortSignal,
  options: UrlPolicyOptions = {},
): Promise<ProgressiveProbeResult> {
  const checked = validateMediaUrl(url, options);
  if (!checked.ok) {
    throw checked.error;
  }

  const response = await fetch(checked.url.href, {
    method: "HEAD",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: signal ?? null,
  });

  if (!response.ok) {
    throw createVideoError(
      response.status === 401 || response.status === 403
        ? "PERMISSION_DENIED"
        : response.status === 410
          ? "SOURCE_EXPIRED"
          : "NETWORK_ERROR",
      `http_status_${response.status}`,
      response.status >= 500,
    );
  }

  const lengthHeader = response.headers.get("content-length");
  const parsedLength = lengthHeader ? Number.parseInt(lengthHeader, 10) : NaN;
  const acceptRanges = (
    response.headers.get("accept-ranges") ?? ""
  ).toLowerCase();

  return {
    finalUrl: checked.url.href,
    contentType: response.headers.get("content-type") ?? undefined,
    contentLength:
      Number.isSafeInteger(parsedLength) && parsedLength >= 0
        ? parsedLength
        : undefined,
    acceptsRanges: acceptRanges.includes("bytes"),
    contentDisposition:
      response.headers.get("content-disposition") ?? undefined,
  };
}

const DEFAULT_RANGE_TIMEOUT_MS = 15_000;

/**
 * Reads a strictly bounded byte range from a progressive media URL.
 * Enforces request timeout, already-aborted signal checks, strict Content-Range
 * validation on HTTP 206, and immediate stream cancellation on HTTP 200.
 */
export async function fetchBoundedMediaRange(
  url: string,
  range: ByteRange,
  maxBytes: number,
  signal?: AbortSignal,
  options: UrlPolicyOptions & { timeoutMs?: number | undefined } = {},
): Promise<{
  bytes: Uint8Array;
  status: number;
  totalLength?: number | undefined;
  contentType?: string | undefined;
  serverIgnoredRange: boolean;
}> {
  signal?.throwIfAborted();
  const checked = validateMediaUrl(url, options);
  if (!checked.ok) throw checked.error;

  const expectedLen = range.end - range.start + 1;
  if (expectedLen <= 0 || expectedLen > maxBytes) {
    throw createVideoError("INVALID_MEDIA", "range_exceeds_budget");
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_RANGE_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      createVideoError("REQUEST_TIMEOUT", "range_timeout", true),
    );
  }, timeoutMs);

  try {
    const response = await fetch(checked.url.href, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Range: `bytes=${range.start}-${range.end}` },
      signal: controller.signal,
    });

    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      throw createVideoError(
        response.status === 401 || response.status === 403
          ? "PERMISSION_DENIED"
          : response.status === 410
            ? "SOURCE_EXPIRED"
            : "NETWORK_ERROR",
        `http_status_${response.status}`,
      );
    }

    const serverIgnoredRange = response.status === 200;
    const contentType = response.headers.get("content-type") ?? undefined;
    let totalLength: number | undefined;

    if (response.status === 206) {
      const contentRange = response.headers.get("content-range");
      const match = contentRange
        ? /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim())
        : null;
      if (!match?.[1] || !match[2] || !match[3]) {
        await response.body?.cancel().catch(() => {});
        throw createVideoError("INVALID_MEDIA", "malformed_content_range");
      }
      const respStart = Number.parseInt(match[1], 10);
      const respEnd = Number.parseInt(match[2], 10);
      const respTotal =
        match[3] === "*" ? undefined : Number.parseInt(match[3], 10);
      if (
        !Number.isSafeInteger(respStart) ||
        !Number.isSafeInteger(respEnd) ||
        respStart !== range.start ||
        respEnd < respStart ||
        (respTotal !== undefined &&
          (!Number.isSafeInteger(respTotal) || respEnd >= respTotal))
      ) {
        await response.body?.cancel().catch(() => {});
        throw createVideoError("INVALID_MEDIA", "mismatched_content_range");
      }
      totalLength = respTotal;
    } else if (serverIgnoredRange) {
      const cl = response.headers.get("content-length");
      const parsed = cl ? Number.parseInt(cl, 10) : NaN;
      if (Number.isSafeInteger(parsed) && parsed >= 0) totalLength = parsed;
    }

    const reader = response.body?.getReader();
    if (!reader) {
      // Never buffer an unbounded HTTP 200 body when ReadableStream is unavailable.
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw createVideoError(
          "STORAGE_QUOTA_EXCEEDED",
          "range_budget_exceeded",
        );
      }
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > maxBytes && !serverIgnoredRange) {
        throw createVideoError(
          "STORAGE_QUOTA_EXCEEDED",
          "range_budget_exceeded",
        );
      }
      return {
        bytes: buf.subarray(0, Math.min(buf.byteLength, maxBytes)),
        status: response.status,
        totalLength,
        contentType,
        serverIgnoredRange,
      };
    }

    const limit = Math.min(expectedLen, maxBytes);
    const out = new Uint8Array(limit);
    let offset = 0;

    try {
      while (offset < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        const copyLen = Math.min(value.byteLength, limit - offset);
        out.set(value.subarray(0, copyLen), offset);
        offset += copyLen;
        if (offset >= limit) {
          // Immediately cancel stream when server ignored Range (HTTP 200)
          controller.abort();
          break;
        }
      }
    } catch (err) {
      if (timedOut) {
        throw createVideoError("REQUEST_TIMEOUT", "range_timeout", true);
      }
      if (offset === 0 || signal?.aborted) throw err;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    if (timedOut) {
      throw createVideoError("REQUEST_TIMEOUT", "range_timeout", true);
    }

    return {
      bytes: out.subarray(0, offset),
      status: response.status,
      totalLength,
      contentType,
      serverIgnoredRange,
    };
  } catch (err) {
    if (timedOut) {
      throw createVideoError("REQUEST_TIMEOUT", "range_timeout", true);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
