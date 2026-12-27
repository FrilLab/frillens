import type { Asset } from "../../types/asset";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { withOperationTimeout } from "../runtime/session";
import { MAX_GLB_CONTAINER_BYTES, MAX_GLB_JSON_BYTES } from "../wasm/glb";
import { assetWorker } from "../workers/client";
import { assetTrust } from "./asset-trust";
import {
  acquireGlbGeometryThumbnail,
  fetchObservedGlbPrefix,
  fetchObservedGlbRange,
  parseGlbPrefix,
  sampleGlbRanges,
} from "./glb-range";
import { inspectObservedGlbStream } from "./glb-stream";
import { ModelPreviewError } from "./model-preview-failure";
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
  preparePreview = false,
  metadataOnly = false,
) {
  const reader = observedGlbReader(tabId, documentId, origin, url, signal);
  const sample = await reader.sample().catch(() => null);
  signal.throwIfAborted();
  const result = sample
    ? await assetWorker
        .run({ operation: "model.metadata.ranges", sample }, signal)
        .catch(() => null)
    : null;
  signal.throwIfAborted();
  const complete = metadataOnly
    ? null
    : await inspectObservedGlbStream(
        { tabId, documentId, origin },
        url,
        signal,
        preparePreview && "card",
      ).catch(() => null);
  signal.throwIfAborted();
  if (complete) return { ...complete, streamed: true as const };
  if (!sample || !result) throw new Error("GLB inspection unavailable");
  return {
    ...result,
    sourceBytes: sample.size,
    streamed: false as const,
    preview: undefined,
  };
}

export function applyGlbMetadata(
  asset: Asset,
  sourceBytes: number,
  details: import("../../types/model").ModelDetails,
  streamed = false,
  previewAdmitted = false,
): Asset {
  // A bounded metadata sample does not prove the complete BIN payload safe.
  if (assetTrust(asset) === "unsafe") return asset;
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
    ...(details.geometryPayload === "invalid"
      ? {
          diagnostic: {
            stage: "security_validation" as const,
            status: "source_unavailable" as const,
            reason: "corrupt_payload",
          },
        }
      : {}),
    validationStage:
      details.geometryPayload === "invalid"
        ? "invalid"
        : streamed && details.validationCoverage === "structural"
          ? "container_validated"
          : "header_inspected",
    originalDownloadState:
      details.geometryPayload === "invalid"
        ? "restricted"
        : "unverified_allowed",
    formatConfidence: "confirmed",
    status:
      details.geometryPayload === "invalid" ? "source_unavailable" : "ready",
    advancedMetadata: {
      kind: "model",
      meshes: details.meshes,
      triangles: details.geometry.triangles,
      coverage: details.validationCoverage,
      ...(streamed && previewAdmitted ? { previewAdmitted: true } : {}),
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
    streamed?: boolean,
    previewAdmitted?: boolean,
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
  const sample = await reader.sample().catch(() => null);
  await assertDocument();
  signal.throwIfAborted();
  const meta = sample
    ? await assetWorker
        .run({ operation: "model.metadata.ranges", sample }, signal)
        .catch(() => null)
    : null;
  await assertDocument();
  signal.throwIfAborted();
  if (sample && meta) onMetadata?.(sample.size, meta.details);
  const complete = await inspectObservedGlbStream(
    document,
    url,
    signal,
    "card",
  ).catch(() => null);
  await assertDocument();
  signal.throwIfAborted();
  if (complete) {
    onMetadata?.(
      complete.sourceBytes,
      complete.details,
      true,
      complete.thumbnailAdmission?.allowed,
    );
    if (!complete.preview)
      throw new ModelPreviewError(
        complete.previewFailure ?? "geometry_unavailable",
      );
    return {
      blob: complete.preview,
      sourceBytes: complete.sourceBytes,
      metadata: {
        kind: "model",
        meshes: complete.details.meshes,
        triangles: complete.details.geometry.triangles,
        coverage: complete.details.validationCoverage,
      },
    };
  }
  if (!sample || !meta) throw new Error("GLB inspection unavailable");
  const selective = await acquireGlbGeometryThumbnail(
    reader.fetchRange,
    signal,
    undefined,
    sample,
  ).catch((error) => {
    signal.throwIfAborted();
    throw new ModelPreviewError(
      error instanceof RangeError ? "geometry_budget" : "geometry_unavailable",
      error instanceof RangeError
        ? "GLB geometry thumbnail budget"
        : "GLB range unavailable",
    );
  });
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
  onStreamInspected?: (
    sourceBytes: number,
    details: import("../../types/model").ModelDetails,
  ) => void;
  render: (blob: Blob, signal: AbortSignal) => Promise<Blob>;
}): Promise<Blob> {
  const selective = await acquireObservedGlbThumbnail(
    options.document,
    options.url,
    options.signal,
    options.assertDocument,
    (sourceBytes, details, streamed, previewAdmitted) => {
      options.publish((latest) =>
        applyGlbMetadata(
          latest,
          sourceBytes,
          details,
          streamed,
          previewAdmitted,
        ),
      );
      options.onInspected();
      if (streamed) options.onStreamInspected?.(sourceBytes, details);
    },
  );
  const png = await options.render(selective.blob, options.signal);
  await options.assertDocument();
  options.signal.throwIfAborted();
  options.publish((latest) => ({
    ...latest,
    previewState: { status: "reduced" },
  }));
  return png;
}
