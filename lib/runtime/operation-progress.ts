import type { Asset } from "../../types/asset";
import {
  isActiveOperationStage,
  isTerminalOperationStage,
  type OperationKind,
  type OperationProgress,
  type OperationStage,
} from "../../types/operation";
import type { DownloadJob, DownloadJobStatus } from "../../types/video";
import { formatAssetBytes } from "../assets/metadata";

export const OPERATION_HISTORY_LIMIT = 50;

/** Bound terminal history, never evict an active operation. */
export function retainedOperationHistory(
  operations: readonly OperationProgress[],
): OperationProgress[] {
  const terminal = operations
    .filter((op) => isTerminalOperationStage(op.stage))
    .reverse()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, OPERATION_HISTORY_LIMIT);
  const keep = new Set(terminal.map((op) => op.id));
  return operations
    .filter((op) => isActiveOperationStage(op.stage) || keep.has(op.id))
    .sort((a, b) => b.startedAt - a.startedAt);
}

const MIN_SAMPLE_WINDOW_MS = 500;
const MAX_SAMPLE_WINDOW_MS = 6_000;
const MAX_SAMPLES = 12;

interface ByteSample {
  bytes: number;
  time: number;
}

/**
 * Computes measured transfer rate (bytes/sec) and reliable ETA from observed byte samples.
 * Never fabricates rates or ETAs when insufficient data exists.
 */
export class TransferRateTracker {
  private readonly samples: ByteSample[] = [];

  record(bytes: number, now = Date.now()): void {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    const last = this.samples[this.samples.length - 1];
    if (last && bytes < last.bytes) {
      // Reset on counter restart
      this.samples.length = 0;
    }
    if (last && now <= last.time) return;
    this.samples.push({ bytes, time: now });
    const cutoff = now - MAX_SAMPLE_WINDOW_MS;
    while (
      this.samples.length > 2 &&
      (this.samples[0]?.time ?? Number.POSITIVE_INFINITY) < cutoff
    ) {
      this.samples.shift();
    }
    while (this.samples.length > MAX_SAMPLES) {
      this.samples.shift();
    }
  }

  rate(): number | undefined {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || this.samples.length < 2) return undefined;
    const elapsedMs = last.time - first.time;
    const deltaBytes = last.bytes - first.bytes;
    if (elapsedMs < MIN_SAMPLE_WINDOW_MS || deltaBytes <= 0) return undefined;
    return Math.round((deltaBytes / elapsedMs) * 1000);
  }

  etaSeconds(completedBytes: number, totalBytes?: number): number | undefined {
    if (
      totalBytes === undefined ||
      !Number.isFinite(totalBytes) ||
      totalBytes <= 0 ||
      completedBytes < 0
    ) {
      return undefined;
    }
    const remaining = totalBytes - completedBytes;
    if (remaining <= 0) return undefined;
    const bytesPerSec = this.rate();
    if (!bytesPerSec || bytesPerSec <= 0) return undefined;
    const seconds = Math.ceil(remaining / bytesPerSec);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  }

  clear(): void {
    this.samples.length = 0;
  }
}

/**
 * Computes determinate percentage from actual completed/total bytes or units.
 * Returns undefined when totals are unknown or zero (honest indeterminate progress).
 * Never returns 100 while an operation is still active (e.g., before finalizing/saving finishes).
 */
export function computeOperationPercent(
  op: Pick<
    OperationProgress,
    | "stage"
    | "completedBytes"
    | "totalBytes"
    | "completedUnits"
    | "totalUnits"
    | "progress"
  >,
): number | undefined {
  if (op.stage === "completed") return 100;
  if (isTerminalOperationStage(op.stage)) {
    return typeof op.progress === "number" && Number.isFinite(op.progress)
      ? Math.max(0, Math.min(99, Math.round(op.progress)))
      : undefined;
  }

  let raw: number | undefined;
  if (
    typeof op.totalUnits === "number" &&
    op.totalUnits > 0 &&
    typeof op.completedUnits === "number" &&
    op.completedUnits >= 0
  ) {
    raw = (op.completedUnits / op.totalUnits) * 100;
  } else if (
    typeof op.totalBytes === "number" &&
    op.totalBytes > 0 &&
    typeof op.completedBytes === "number" &&
    op.completedBytes >= 0
  ) {
    raw = (op.completedBytes / op.totalBytes) * 100;
  } else if (typeof op.progress === "number" && Number.isFinite(op.progress)) {
    raw = op.progress;
  }

  if (raw === undefined || !Number.isFinite(raw)) return undefined;
  return Math.max(0, Math.min(99, Math.round(raw)));
}

/**
 * Enforces operation state transitions:
 * - A cancelled operation can never later transition to completed.
 * - Completed always sets progress to 100 and cancellable to false.
 * - Terminal stages clear cancellable, transferRate, and ETA.
 */
export function mergeOperationUpdate(
  existing: OperationProgress | undefined,
  next: OperationProgress,
): OperationProgress {
  if (
    existing &&
    existing.stage === "cancelled" &&
    next.stage !== "cancelled"
  ) {
    return existing;
  }
  if (
    existing &&
    isTerminalOperationStage(existing.stage) &&
    isActiveOperationStage(next.stage)
  ) {
    return existing;
  }

  const merged: OperationProgress = existing
    ? {
        ...existing,
        ...next,
        startedAt: existing.startedAt,
      }
    : { ...next };

  const percent = computeOperationPercent(merged);
  if (percent !== undefined) {
    merged.progress = percent;
  } else {
    delete merged.progress;
  }

  if (isTerminalOperationStage(merged.stage)) {
    merged.cancellable = false;
    delete merged.transferRate;
    delete merged.estimatedRemainingSeconds;
  }

  return merged;
}

function mapVideoStatusToStage(status: DownloadJobStatus): OperationStage {
  switch (status) {
    case "queued":
      return "queued";
    case "preparing":
      return "preparing";
    case "downloading":
      return "downloading";
    case "processing":
      return "processing";
    case "muxing":
      return "muxing";
    case "finalizing":
      return "finalizing";
    case "saving":
      return "saving";
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "paused":
      return "interrupted";
    case "failed":
      return "failed";
  }
}

function mapVideoProtocolToKind(job: DownloadJob): OperationKind {
  if (job.protocol === "hls") return "hls-download";
  if (job.protocol === "dash") return "dash-download";
  if (job.outputFormat === "audio") return "audio-download";
  return "video-download";
}

/**
 * Adapter that projects an existing VideoDownloadManager DownloadJob into
 * the shared OperationProgress contract without replacing DownloadJob.
 */
export function videoJobToOperationProgress(
  job: DownloadJob,
): OperationProgress {
  const stage = mapVideoStatusToStage(job.status);
  const active = isActiveOperationStage(stage);
  const hasSegments =
    typeof job.totalSegments === "number" && job.totalSegments > 0;

  const base: OperationProgress = {
    id: job.id,
    name: job.filename,
    kind: mapVideoProtocolToKind(job),
    stage,
    tabId: job.tabId,
    completedBytes: job.downloadedBytes,
    ...(job.totalBytes !== undefined && job.totalBytes > 0
      ? { totalBytes: job.totalBytes }
      : {}),
    ...(hasSegments
      ? {
          completedUnits: job.completedSegments ?? 0,
          totalUnits: job.totalSegments,
          unit: "segments" as const,
        }
      : {}),
    ...(active && job.transferRate !== undefined && job.transferRate > 0
      ? { transferRate: job.transferRate }
      : {}),
    ...(active &&
    job.estimatedRemainingTime !== undefined &&
    job.estimatedRemainingTime > 0
      ? { estimatedRemainingSeconds: Math.ceil(job.estimatedRemainingTime) }
      : {}),
    startedAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.browserDownloadId !== undefined
      ? { browserDownloadId: job.browserDownloadId }
      : {}),
    cancellable: active && job.cancellable !== false,
    retryable:
      stage === "failed" || stage === "interrupted" || stage === "cancelled",
    canPause: false,
    canResume: false,
    ...(job.error ? { error: job.error.messageKey } : {}),
  };

  const progress = computeOperationPercent(base);
  if (progress !== undefined) {
    base.progress = progress;
  }
  return base;
}

export function assetOperationKind(
  asset: Pick<Asset, "category" | "format">,
): OperationKind {
  if (asset.format === "svg") return "svg-download";
  if (asset.category === "video") return "video-download";
  if (asset.category === "audio") return "audio-download";
  if (asset.category === "model") return "model-export";
  if (asset.format === "hdr" || asset.format === "ktx2") {
    return "texture-download";
  }
  return "image-download";
}

export function formatTransferRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return `${formatAssetBytes(bytesPerSec)}/s`;
}

export function formatRemainingSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded}s`;
  const minutes = Math.floor(rounded / 60);
  const remSec = rounded % 60;
  if (minutes < 60) {
    return remSec > 0 ? `${minutes}m ${remSec}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}
