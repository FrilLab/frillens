import { httpUrl } from "../runtime/http-url";
import { assetWorker } from "../workers/client";
import type { StreamRasterFormat } from "../wasm/raster";
import { readStream } from "./binary-source";
import { MAX_MEDIA_BYTES } from "./resource";

// Two copies (network chunks and immutable Blob) fit the existing pending budget.
export const MAX_ISOLATED_PREVIEW_BYTES = MAX_MEDIA_BYTES / 2;

/** Never pass an unvalidated remote URL to a native decoder. */
export async function readIsolatedRasterPreview(
  source: string,
  format: StreamRasterFormat,
  limit: number,
  signal: AbortSignal,
): Promise<Blob> {
  const url = httpUrl(source);
  if (
    !url ||
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit > MAX_ISOLATED_PREVIEW_BYTES
  )
    throw new Error("unavailable");
  const controller = new AbortController();
  const lifetime = AbortSignal.any([
    signal,
    controller.signal,
    AbortSignal.timeout(30_000),
  ]);
  try {
    lifetime.throwIfAborted();
    const response = await fetch(url.href, {
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: lifetime,
    });
    if (
      response.status !== 200 ||
      response.headers.has("content-range") ||
      !response.body
    )
      throw new Error("unavailable");
    const length = Number(response.headers.get("content-length") ?? "");
    if (length > limit) throw new Error("oversize");
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    for await (const chunk of readStream(response.body, lifetime)) {
      total += chunk.byteLength;
      if (total > limit) throw new Error("oversize");
      chunks.push(new Uint8Array(chunk));
    }
    if (!total) throw new Error("unavailable");
    const blob = new Blob(chunks, { type: `image/${format}` });
    chunks.length = 0;
    const result = await assetWorker.run(
      {
        operation: "raster.stream",
        stream: blob.stream(),
        size: blob.size,
        format,
      },
      lifetime,
    );
    lifetime.throwIfAborted();
    if (
      result.status !== "valid" ||
      result.bytes !== blob.size ||
      result.width < 1 ||
      result.height < 1 ||
      result.width > 16_384 ||
      result.height > 16_384 ||
      result.width * result.height > 40_000_000
    )
      throw new Error("unavailable");
    return blob;
  } finally {
    controller.abort();
  }
}
