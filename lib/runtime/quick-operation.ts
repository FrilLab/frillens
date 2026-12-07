import type { SequenceFormat } from "../../types/image-sequence";

import type { QuickSurface } from "../../types/operation";

export type { QuickSurface } from "../../types/operation";
export type QuickOperation =
  | "archive"
  | "media-save"
  | "media-inspect"
  | "video-download"
  | "hls-download"
  | "dash-download"
  | "live-recording"
  | "media-mux"
  | "raster-export"
  | "model-export"
  | "texture-process"
  | "download-handoff";

export const LONG_OPERATION_THRESHOLD_MS = 10_000;

/** Conservative baseline throughput (~10 MiB/s) when no measured throughput is available. */
export const DEFAULT_TRANSFER_THROUGHPUT_BPS = 10 * 1024 * 1024;
/** Per-file validation + archive packaging overhead estimate (ms). */
const PER_FILE_OVERHEAD_MS = 250;
/** Per-segment fetch + processing overhead estimate (ms). */
const PER_SEGMENT_OVERHEAD_MS = 350;

export interface SequenceArchive {
  name: string;
  format: SequenceFormat;
  width: number;
  height: number;
}

export interface QuickHandoffExportConfig {
  safeMode?: boolean;
  verifiedOnly?: boolean;
  format?: string;
  quality?: number;
  width?: number;
  height?: number;
  variantId?: string;
  audioTrackId?: string;
  audioOnly?: boolean;
  videoOnly?: boolean;
  outputFormat?: string;
  filename?: string;
}

export interface OperationDurationEvidence {
  operation?: QuickOperation;
  knownBytes?: number;
  measuredThroughputBytesPerSec?: number;
  fileCount?: number;
  segmentCount?: number;
  requiresDecoding?: boolean;
  requiresCompression?: boolean;
  requiresMuxing?: boolean;
  needsFile?: boolean;
  isLive?: boolean;
  protocol?: "progressive" | "hls" | "dash" | "blob" | "unknown";
  previousDurationMs?: number;
  expensiveProcessing?: boolean;
}

export interface QuickOperationRequest extends OperationDurationEvidence {
  operation: QuickOperation;
  assetIds: number[];
  knownBytes: number;
  needsFile: boolean;
  sequence?: SequenceArchive;
  operationId?: string;
  exportConfig?: QuickHandoffExportConfig;
}

export type OperationRoute =
  | "direct"
  | "recommended"
  | "required"
  | "unavailable";

export function isPredictablyLongOperation(
  evidence: OperationDurationEvidence,
): boolean {
  if (
    evidence.operation === "hls-download" ||
    evidence.operation === "dash-download" ||
    evidence.operation === "live-recording" ||
    evidence.operation === "media-mux"
  ) {
    return true;
  }
  if (
    evidence.protocol === "hls" ||
    evidence.protocol === "dash" ||
    evidence.isLive
  ) {
    return true;
  }
  if (evidence.requiresMuxing || evidence.expensiveProcessing) {
    return true;
  }
  if (evidence.needsFile) {
    return true;
  }
  return false;
}

/**
 * Estimates operation duration in milliseconds from available local evidence.
 * Returns null when insufficient evidence exists (unknown size & no complexity signals).
 * Never performs network requests.
 */
export function estimateOperationDurationMs(
  evidence: OperationDurationEvidence,
): number | null {
  const bytes =
    typeof evidence.knownBytes === "number" &&
    Number.isFinite(evidence.knownBytes) &&
    evidence.knownBytes > 0
      ? evidence.knownBytes
      : 0;
  const throughput =
    typeof evidence.measuredThroughputBytesPerSec === "number" &&
    Number.isFinite(evidence.measuredThroughputBytesPerSec) &&
    evidence.measuredThroughputBytesPerSec > 0
      ? evidence.measuredThroughputBytesPerSec
      : DEFAULT_TRANSFER_THROUGHPUT_BPS;
  const files =
    typeof evidence.fileCount === "number" &&
    Number.isFinite(evidence.fileCount) &&
    evidence.fileCount > 0
      ? Math.floor(evidence.fileCount)
      : 0;
  const segments =
    typeof evidence.segmentCount === "number" &&
    Number.isFinite(evidence.segmentCount) &&
    evidence.segmentCount > 0
      ? Math.floor(evidence.segmentCount)
      : 0;
  const previous =
    typeof evidence.previousDurationMs === "number" &&
    Number.isFinite(evidence.previousDurationMs) &&
    evidence.previousDurationMs > 0
      ? evidence.previousDurationMs
      : 0;

  const hasEvidence =
    bytes > 0 ||
    files > 1 ||
    segments > 0 ||
    previous > 0 ||
    Boolean(evidence.requiresDecoding) ||
    Boolean(evidence.requiresCompression) ||
    Boolean(evidence.requiresMuxing) ||
    Boolean(evidence.expensiveProcessing);

  if (!hasEvidence) return null;

  let totalMs = 0;
  if (bytes > 0) {
    totalMs += (bytes / throughput) * 1000;
  }
  if (files > 1) {
    totalMs += files * PER_FILE_OVERHEAD_MS;
  }
  if (segments > 0) {
    totalMs += segments * PER_SEGMENT_OVERHEAD_MS;
  }
  if (evidence.requiresDecoding) {
    totalMs = totalMs * 1.25 + 1_500;
  }
  if (evidence.requiresCompression) {
    totalMs = totalMs * 1.2 + 2_000;
  }
  if (evidence.requiresMuxing) {
    totalMs = totalMs * 1.3 + 4_000;
  }
  if (evidence.expensiveProcessing) {
    totalMs = Math.max(totalMs, LONG_OPERATION_THRESHOLD_MS);
  }
  if (previous > 0) {
    totalMs = totalMs > 0 ? Math.max(totalMs, previous) : previous;
  }

  return Math.round(totalMs);
}

export function routeQuickOperation(
  surface: QuickSurface,
  request: OperationDurationEvidence & { needsFile?: boolean },
  capability: { fileDestination: boolean; canOpenSidePanel: boolean },
): OperationRoute {
  if (request.needsFile && !capability.fileDestination) {
    return surface === "popup" && capability.canOpenSidePanel
      ? "required"
      : "unavailable";
  }

  if (surface !== "popup" || !capability.canOpenSidePanel) {
    return "direct";
  }

  if (isPredictablyLongOperation(request)) {
    return "recommended";
  }

  const estimatedMs = estimateOperationDurationMs(request);
  if (estimatedMs !== null && estimatedMs >= LONG_OPERATION_THRESHOLD_MS) {
    return "recommended";
  }

  return "direct";
}

export interface QuickDocumentScope {
  tabId: number;
  windowId: number;
  documentId: string;
  origin: string;
  href: string;
  generation: string;
}

export interface QuickHandoff {
  scope: QuickDocumentScope;
  operation: QuickOperation;
  sources: string[];
  nonce: string;
  sequence?: SequenceArchive;
  operationId?: string;
  exportConfig?: QuickHandoffExportConfig;
}

export const QUICK_HANDOFF = "frillens-quick-handoff";

export function handoffKey(tabId: number) {
  return `quick-handoff:${tabId}`;
}

export async function assetSourceId(source: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(source),
  );
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
