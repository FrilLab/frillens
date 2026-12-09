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

// Only called with URLs already admitted by the active document session.
function observedGlbReader(
  tabId: number,
  documentId: string,
  origin: string,
  url: string,
  signal: AbortSignal,
) {
  const target = { tabId, documentIds: [documentId] };
  const allowExternal = new URL(url).origin !== origin;
  const fetchRange = async (
    start: number,
    length: number,
    tag: string | null,
  ) => {
    const [reply] = await withOperationTimeout(
      chrome.scripting.executeScript({
        target,
        func: fetchObservedGlbRange,
        args: [url, origin, start, length, tag, allowExternal],
      }),
      8000,
      signal,
    );
    return reply?.result ?? null;
  };
  const sample = () =>
    sampleGlbRanges(fetchRange, signal).catch(async () => {
      signal.throwIfAborted();
      const [reply] = await withOperationTimeout(
        chrome.scripting.executeScript({
          target,
          func: fetchObservedGlbPrefix,
          args: [
            url,
            origin,
            MAX_GLB_CONTAINER_BYTES,
            MAX_GLB_JSON_BYTES,
            allowExternal,
          ],
        }),
        8000,
        signal,
      );
      signal.throwIfAborted();
      return parseGlbPrefix(reply?.result ?? null);
    });
  return { fetchRange, sample };
}

export async function inspectObservedGlbRanges(
  tabId: number,
  documentId: string,
  origin: string,
  url: string,
  signal: AbortSignal,
) {
  const reader = observedGlbReader(tabId, documentId, origin, url, signal);
  const sample = await reader.sample();
  const result = await assetWorker.run(
    { operation: "model.metadata.ranges", sample },
    signal,
  );
  return { ...result, sourceBytes: sample.size };
}

export function applyGlbMetadata(
  asset: Asset,
  sourceBytes: number,
  details: import("../../types/model").ModelDetails,
): Asset {
  // A bounded metadata sample does not prove the complete BIN payload safe.
  const { diagnostic, advancedThumbnailStatus, ...rest } = asset;
  return {
    ...rest,
    ...(diagnostic &&
    diagnostic.status !== "size_limit_exceeded" &&
    diagnostic.status !== "source_unavailable"
      ? { diagnostic }
      : {}),
    ...(advancedThumbnailStatus
      ? {
          advancedThumbnailStatus:
            advancedThumbnailStatus === "limit"
              ? ("rendering_failed" as const)
              : advancedThumbnailStatus,
        }
      : {}),
    size: sourceBytes,
    formatConfidence: "confirmed",
    status: "ready",
    advancedMetadata: {
      kind: "model",
      meshes: details.meshes,
      triangles: details.geometry.triangles,
      coverage: details.validationCoverage,
    },
  };
}

export async function acquireObservedGlbThumbnail(
  document: QuickDocumentScope,
  url: string,
  signal: AbortSignal,
  assertDocument: () => Promise<void>,
  onMetadata?: (
    sourceBytes: number,
    details: import("../../types/model").ModelDetails,
  ) => void,
): Promise<{
  blob: Blob;
  sourceBytes: number;
  metadata: Extract<NonNullable<Asset["advancedMetadata"]>, { kind: "model" }>;
}> {
  const reader = observedGlbReader(
    document.tabId,
    document.documentId,
    document.origin,
    url,
    signal,
  );
  const sample = await reader.sample();
  await assertDocument();
  signal.throwIfAborted();
  const meta = await assetWorker.run(
    { operation: "model.metadata.ranges", sample },
    signal,
  );
  await assertDocument();
  signal.throwIfAborted();
  onMetadata?.(sample.size, meta.details);
  const selective = await acquireGlbGeometryThumbnail(
    reader.fetchRange,
    signal,
    undefined,
    sample,
  );
  await assertDocument();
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
    (sourceBytes, details) => {
      options.publish((latest) =>
        applyGlbMetadata(latest, sourceBytes, details),
      );
      options.onInspected();
    },
  );
  const png = await options.render(selective.blob, options.signal);
  await options.assertDocument();
  options.signal.throwIfAborted();
  return png;
}
