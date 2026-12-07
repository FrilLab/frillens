import type { Asset } from "../../types/asset";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { withOperationTimeout } from "../runtime/session";
import { MAX_GLB_CONTAINER_BYTES, MAX_GLB_JSON_BYTES } from "../wasm/glb";
import { assetWorker } from "../workers/client";
import {
  acquireGlbGeometryThumbnail,
  fetchObservedGlbPrefix,
  fetchObservedGlbRange,
  parseGlbPrefix,
  sampleGlbRanges,
} from "./glb-range";
import { SvgStageError } from "./svg/types";

export function isOversizeThumbnailError(error: unknown): boolean {
  return (
    error instanceof RangeError ||
    (error instanceof SvgStageError &&
      error.diagnostic.status === "size_limit_exceeded") ||
    (error instanceof Error && /body size/i.test(error.message))
  );
}

export async function inspectObservedGlbRanges(
  tabId: number,
  documentId: string,
  origin: string,
  url: string,
  signal: AbortSignal,
) {
  const target = { tabId, documentIds: [documentId] };
  const sample = await sampleGlbRanges(async (start, length, tag) => {
    const [reply] = await withOperationTimeout(
      chrome.scripting.executeScript({
        target,
        func: fetchObservedGlbRange,
        args: [url, origin, start, length, tag],
      }),
      8000,
      signal,
    );
    return reply?.result ?? null;
  }, signal).catch(async () => {
    signal.throwIfAborted();
    const [reply] = await withOperationTimeout(
      chrome.scripting.executeScript({
        target,
        func: fetchObservedGlbPrefix,
        args: [url, origin, MAX_GLB_CONTAINER_BYTES, MAX_GLB_JSON_BYTES],
      }),
      8000,
      signal,
    );
    signal.throwIfAborted();
    return parseGlbPrefix(reply?.result ?? null);
  });
  const result = await assetWorker.run(
    { operation: "model.metadata.ranges", sample },
    signal,
  );
  return { ...result, sourceBytes: sample.size };
}

export async function acquireObservedGlbThumbnail(
  document: QuickDocumentScope,
  url: string,
  signal: AbortSignal,
  assertDocument: () => Promise<void>,
): Promise<{
  blob: Blob;
  sourceBytes: number;
  metadata: Extract<NonNullable<Asset["advancedMetadata"]>, { kind: "model" }>;
}> {
  const target = {
    tabId: document.tabId,
    documentIds: [document.documentId],
  };
  const selective = await acquireGlbGeometryThumbnail(
    async (start, length, tag) => {
      const [reply] = await withOperationTimeout(
        chrome.scripting.executeScript({
          target,
          func: fetchObservedGlbRange,
          args: [url, document.origin, start, length, tag],
        }),
        8000,
        signal,
      );
      return reply?.result ?? null;
    },
    signal,
  );
  await assertDocument();
  signal.throwIfAborted();
  const meta = await assetWorker.run(
    { operation: "model.metadata.ranges", sample: selective.sample },
    signal,
  );
  signal.throwIfAborted();
  return {
    blob: selective.blob,
    sourceBytes: selective.sourceBytes,
    metadata: {
      kind: "model",
      meshes: meta.details.meshes,
      triangles: meta.details.geometry.triangles,
      coverage: meta.details.validationCoverage,
    },
  };
}

export async function renderObservedGlbThumbnail(options: {
  document: QuickDocumentScope;
  url: string;
  signal: AbortSignal;
  assertDocument: () => Promise<void>;
  publish: (update: (item: Asset) => Asset) => void;
  onInspected: () => void;
  render: (blob: Blob, signal: AbortSignal) => Promise<Blob>;
}): Promise<Blob> {
  const selective = await acquireObservedGlbThumbnail(
    options.document,
    options.url,
    options.signal,
    options.assertDocument,
  );
  options.publish((latest) => ({
    ...latest,
    size: selective.sourceBytes,
    formatConfidence: "confirmed",
    status: "ready",
    advancedMetadata: selective.metadata,
  }));
  options.onInspected();
  const png = await options.render(selective.blob, options.signal);
  await options.assertDocument();
  options.signal.throwIfAborted();
  return png;
}
