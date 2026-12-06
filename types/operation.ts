import type { QuickSurface } from "../lib/runtime/quick-operation";

export type OperationStage =
  | "queued"
  | "preparing"
  | "acquiring"
  | "validating"
  | "downloading"
  | "decoding"
  | "processing"
  | "compressing"
  | "muxing"
  | "finalizing"
  | "saving"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "failed";

export type OperationUnit = "files" | "segments" | "frames" | "scanlines";

export type OperationKind =
  | "image-download"
  | "svg-download"
  | "raster-export"
  | "video-download"
  | "audio-download"
  | "hls-download"
  | "dash-download"
  | "media-mux"
  | "zip-export"
  | "sequence-export"
  | "model-export"
  | "texture-download"
  | "asset-inspection"
  | "media-save"
  | (string & {});

export interface OperationProgress {
  id: string;
  name: string;
  kind: OperationKind;
  stage: OperationStage;

  tabId?: number | undefined;
  surface?: QuickSurface | undefined;

  completedBytes?: number | undefined;
  totalBytes?: number | undefined;

  completedUnits?: number | undefined;
  totalUnits?: number | undefined;

  unit?: OperationUnit | undefined;

  /** Determinate percentage (0..100). Undefined when indeterminate. Never 100 before completed. */
  progress?: number | undefined;
  /** Measured transfer rate in bytes per second. */
  transferRate?: number | undefined;
  /** Estimated remaining time in seconds when reliable. */
  estimatedRemainingSeconds?: number | undefined;

  startedAt: number;
  updatedAt: number;

  browserDownloadId?: number | undefined;

  cancellable: boolean;
  retryable?: boolean | undefined;
  canPause?: boolean | undefined;
  canResume?: boolean | undefined;
  error?: string | undefined;
}

export const ACTIVE_OPERATION_STAGES: ReadonlySet<OperationStage> = new Set([
  "queued",
  "preparing",
  "acquiring",
  "validating",
  "downloading",
  "decoding",
  "processing",
  "compressing",
  "muxing",
  "finalizing",
  "saving",
]);

export const TERMINAL_OPERATION_STAGES: ReadonlySet<OperationStage> = new Set([
  "completed",
  "cancelled",
  "interrupted",
  "failed",
]);

export function isActiveOperationStage(stage: OperationStage): boolean {
  return ACTIVE_OPERATION_STAGES.has(stage);
}

export function isTerminalOperationStage(stage: OperationStage): boolean {
  return TERMINAL_OPERATION_STAGES.has(stage);
}
