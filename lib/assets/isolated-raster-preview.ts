import { httpUrl } from "../runtime/http-url";
import { markTaskPriority, taskPriority } from "../runtime/task-priority";
import type { StreamRasterFormat } from "../wasm/raster";
import { assetWorker } from "../workers/client";
import { BINARY_CHUNK_BYTES, readStream } from "./binary-source";
import {
  type DiskRasterPreview,
  MAX_DISK_RASTER_BYTES,
} from "./raster-preview-policy";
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

/** A transferred BYOB stream gives the Worker bounded chunks with backpressure.
 * The Worker owns staging and returns only a reduced PNG, never the file.
 */
export async function readDiskRasterPreview(
  source: string,
  format: StreamRasterFormat,
  edge: 180 | 1024,
  signal: AbortSignal,
): Promise<DiskRasterPreview> {
  const url = httpUrl(source);
  if (!url) throw new Error("unavailable");
  const controller = new AbortController();
  const lifetime = markTaskPriority(
    AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120_000)]),
    taskPriority(signal),
  );
  let reader: ReadableStreamBYOBReader | undefined;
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
    const encoding = response.headers.get("content-encoding");
    const length = Number(response.headers.get("content-length") ?? "");
    const size =
      (!encoding || encoding.toLowerCase() === "identity") &&
      Number.isSafeInteger(length) &&
      length > 0
        ? length
        : null;
    if (size !== null && size > MAX_DISK_RASTER_BYTES)
      throw new Error("oversize");
    const input = response.body.getReader({ mode: "byob" });
    reader = input;
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(output) {
          lifetime.throwIfAborted();
          const { done, value } = await input.read(
            new Uint8Array(BINARY_CHUNK_BYTES),
          );
          lifetime.throwIfAborted();
          if (value?.length) output.enqueue(value);
          if (done) output.close();
        },
        cancel: () => input.cancel(),
      },
      { highWaterMark: 0 },
    );
    return await assetWorker.run(
      { operation: "raster.disk-preview", stream, format, size, edge },
      lifetime,
    );
  } finally {
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}
