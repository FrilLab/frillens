import type { ByteRange } from "../../../../types/video";
import {
  createVideoError,
  type UrlPolicyOptions,
  validateMediaUrl,
  validateRedirectUrl,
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
    redirect: "manual",
    signal: signal ?? null,
  });

  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (location) {
      const redirectCheck = validateRedirectUrl(
        checked.url.href,
        new URL(location, checked.url.href).href,
        options,
      );
      if (!redirectCheck.ok) throw redirectCheck.error;
      return probeProgressiveMedia(redirectCheck.url.href, signal, options);
    }
  }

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

/**
 * Reads a strictly bounded byte range from a progressive media URL.
 * Safely aborts immediately if the server ignores Range and responds with HTTP 200
 * so we never accidentally buffer an entire multi-GB file in memory.
 */
export async function fetchBoundedMediaRange(
  url: string,
  range: ByteRange,
  maxBytes: number,
  signal?: AbortSignal,
  options: UrlPolicyOptions = {},
): Promise<{
  bytes: Uint8Array;
  status: number;
  totalLength?: number | undefined;
  contentType?: string | undefined;
  serverIgnoredRange: boolean;
}> {
  const checked = validateMediaUrl(url, options);
  if (!checked.ok) throw checked.error;

  const expectedLen = range.end - range.start + 1;
  if (expectedLen <= 0 || expectedLen > maxBytes) {
    throw createVideoError("INVALID_MEDIA", "range_exceeds_budget");
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(checked.url.href, {
      method: "GET",
      credentials: "omit",
      headers: { Range: `bytes=${range.start}-${range.end}` },
      signal: controller.signal,
    });

    if (!response.ok && response.status !== 206) {
      throw createVideoError(
        response.status === 401 || response.status === 403
          ? "PERMISSION_DENIED"
          : "NETWORK_ERROR",
        `http_status_${response.status}`,
      );
    }

    const serverIgnoredRange = response.status === 200;
    const contentType = response.headers.get("content-type") ?? undefined;
    let totalLength: number | undefined;
    const contentRange = response.headers.get("content-range");
    if (contentRange) {
      const match = /\/(\d+)$/.exec(contentRange);
      if (match?.[1]) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isSafeInteger(parsed) && parsed >= 0) totalLength = parsed;
      }
    } else if (serverIgnoredRange) {
      const cl = response.headers.get("content-length");
      const parsed = cl ? Number.parseInt(cl, 10) : NaN;
      if (Number.isSafeInteger(parsed) && parsed >= 0) totalLength = parsed;
    }

    const reader = response.body?.getReader();
    if (!reader) {
      const buf = new Uint8Array(await response.arrayBuffer());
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
      if (offset === 0 || signal?.aborted) throw err;
    } finally {
      await reader.cancel().catch(() => {});
    }

    return {
      bytes: out.subarray(0, offset),
      status: response.status,
      totalLength,
      contentType,
      serverIgnoredRange,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
