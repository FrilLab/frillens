import {
  assertMediaDownloadAllowed,
  createVideoError,
  DEFAULT_VIDEO_BUDGET,
  type UrlPolicyOptions,
} from "../security/media-policy";

export interface BoundedManifestFetchOptions {
  pageUrl?: string | undefined;
  signal?: AbortSignal | undefined;
  urlPolicy?: UrlPolicyOptions | undefined;
  maxBytes?: number | undefined;
  timeoutMs?: number | undefined;
  cache?: RequestCache | undefined;
}

const DEFAULT_MANIFEST_TIMEOUT_MS = 20_000;

/**
 * Single centralized, streaming-bounded manifest fetcher for HLS (master, media,
 * audio, live) and DASH MPD playlists.
 *
 * - Enforces DEFAULT_VIDEO_BUDGET.maxManifestBytes on actual received bytes
 *   before decoding, even when Content-Length is absent or inaccurate.
 * - Cancels response bodies immediately on budget overflow or abort.
 * - Uses strict UTF-8 decoding and enforces URL/redirect/credential/origin policy.
 */
export async function fetchBoundedManifestText(
  url: string,
  options: BoundedManifestFetchOptions = {},
): Promise<string> {
  const checked = assertMediaDownloadAllowed(
    url,
    "none",
    options.pageUrl,
    options.urlPolicy,
  );
  if (!checked.ok) throw checked.error;

  const maxBytes = options.maxBytes ?? DEFAULT_VIDEO_BUDGET.maxManifestBytes;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS;

  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(
        createVideoError("REQUEST_TIMEOUT", "manifest_timeout", true),
      ),
    timeoutMs,
  );

  try {
    const response = await fetch(checked.url.href, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      ...(options.cache ? { cache: options.cache } : {}),
      signal: controller.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw createVideoError(
        response.status === 401 || response.status === 403
          ? "PERMISSION_DENIED"
          : response.status === 410
            ? "SOURCE_EXPIRED"
            : "NETWORK_ERROR",
        `manifest_http_${response.status}`,
        response.status >= 500 || response.status === 429,
      );
    }

    const declaredLength = Number(response.headers.get("content-length") ?? "");
    if (
      Number.isFinite(declaredLength) &&
      declaredLength > 0 &&
      declaredLength > maxBytes
    ) {
      await response.body?.cancel().catch(() => {});
      throw createVideoError(
        "STORAGE_QUOTA_EXCEEDED",
        "manifest_budget_exceeded",
      );
    }

    let bytes: Uint8Array;
    if (response.body) {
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
              "manifest_budget_exceeded",
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw createVideoError(
          "STORAGE_QUOTA_EXCEEDED",
          "manifest_budget_exceeded",
        );
      }
      bytes = buf;
    }

    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw createVideoError("INVALID_MANIFEST", "manifest_invalid_utf8");
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
