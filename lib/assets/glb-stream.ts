import { acquireObservedStreamLock } from "../runtime/observed-stream-lock";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { withOperationTimeout } from "../runtime/session";
import { MAX_GLB_CONTAINER_BYTES } from "../wasm/glb";
import { assetWorker } from "../workers/client";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import type { ModelProgress } from "./model-progress";
import { observedResourceChunk } from "./observed-stream";

/** Sequential fallback for an already admitted, document-owned GLB URL.
 * Only one bounded page chunk is transferred at a time. The Worker owns
 * staging, byte-count checks, validation, and compact preview preparation.
 */
export async function inspectObservedGlbStream(
  document: Pick<QuickDocumentScope, "tabId" | "documentId" | "origin">,
  url: string,
  parent: AbortSignal,
  preview: false | "card" | "detail",
  progress?: (value: ModelProgress) => void,
) {
  // Cards share the lane, so they keep a total limit. A model the user opened
  // may take longer and only stops when its transfer stalls.
  const detail = preview === "detail";
  const signal = detail
    ? parent
    : AbortSignal.any([parent, AbortSignal.timeout(120_000)]);
  const stallMs = detail ? 30_000 : 8000;
  const { tabId, documentId, origin } = document;
  const token = crypto.randomUUID();
  const target = { tabId, documentIds: [documentId] };
  const execute = (action: "open" | "read" | "close") =>
    chrome.scripting.executeScript({
      target,
      func: observedResourceChunk,
      args: [
        token,
        action,
        url,
        origin,
        "model/gltf-binary",
        MAX_GLB_CONTAINER_BYTES,
        new URL(url).origin !== origin,
      ],
    });
  let opened = false;
  let unlock: (() => void) | undefined;
  try {
    unlock = await acquireObservedStreamLock(documentId, signal);
    signal.throwIfAborted();
    opened = true;
    const [reply] = await withOperationTimeout(
      execute("open"),
      stallMs,
      signal,
    );
    const source = reply?.result;
    if (!source || source.reason || !("size" in source))
      throw new Error("GLB stream unavailable");
    const size = source.size ?? null;
    if (
      size !== null &&
      (!Number.isSafeInteger(size) ||
        size < 20 ||
        size > MAX_GLB_CONTAINER_BYTES)
    )
      throw new Error("GLB invalid response size");
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          signal.throwIfAborted();
          const [next] = await withOperationTimeout(
            execute("read"),
            stallMs,
            signal,
          );
          const part = next?.result;
          if (
            !part ||
            typeof part.body !== "string" ||
            typeof part.done !== "boolean" ||
            part.body.length > Math.ceil(BINARY_CHUNK_BYTES / 3) * 4
          )
            throw new Error("GLB stream incomplete");
          const bytes = base64Bytes(part.body);
          if (
            bytes.length > BINARY_CHUNK_BYTES ||
            (!part.done && bytes.length === 0)
          )
            throw new Error("GLB invalid chunk");
          if (bytes.length) controller.enqueue(bytes);
          if (part.done) controller.close();
        },
      },
      // Fetch the next chunk while the Worker stores the current one.
      { highWaterMark: 1 },
    );
    const job = { operation: "model.stream" as const, stream, size, preview };
    return await assetWorker.run(
      job,
      signal,
      progress &&
        ((completed, total, stage = "download") =>
          progress({ stage, completed, total })),
    );
  } finally {
    try {
      if (opened)
        await withOperationTimeout(
          execute("close"),
          1000,
          new AbortController().signal,
        ).catch(() => {});
    } finally {
      unlock?.();
    }
  }
}
