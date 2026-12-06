import {
  ExternalLink,
  FolderOpen,
  PanelRight,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { formatAssetBytes } from "../../lib/assets/metadata";
import {
  computeOperationPercent,
  formatRemainingSeconds,
  formatTransferRate,
} from "../../lib/runtime/operation-progress";
import {
  LONG_OPERATION_THRESHOLD_MS,
  type QuickSurface,
} from "../../lib/runtime/quick-operation";
import {
  isActiveOperationStage,
  isTerminalOperationStage,
  type OperationProgress,
  type OperationStage,
  type OperationUnit,
} from "../../types/operation";
import { Button } from "../ui/button";

const msg = (key: string, sub?: string | string[]) =>
  chrome.i18n.getMessage(key, sub) || key;

export function operationStageLabelKey(stage: OperationStage): string {
  switch (stage) {
    case "queued":
      return "operationStageQueued";
    case "preparing":
      return "operationStagePreparing";
    case "acquiring":
      return "operationStageAcquiring";
    case "validating":
      return "operationStageValidating";
    case "downloading":
      return "operationStageDownloading";
    case "decoding":
      return "operationStageDecoding";
    case "processing":
      return "operationStageProcessing";
    case "compressing":
      return "operationStageCompressing";
    case "muxing":
      return "operationStageMuxing";
    case "finalizing":
      return "operationStageFinalizing";
    case "saving":
      return "operationStageSaving";
    case "completed":
      return "operationStageCompleted";
    case "cancelled":
      return "operationStageCancelled";
    case "interrupted":
      return "operationStageInterrupted";
    case "failed":
      return "operationStageFailed";
  }
}

function unitLabelKey(unit: OperationUnit): string {
  switch (unit) {
    case "files":
      return "operationUnitFiles";
    case "segments":
      return "operationUnitSegments";
    case "frames":
      return "operationUnitFrames";
    case "scanlines":
      return "operationUnitScanlines";
  }
}

export interface DownloadsPanelProps {
  operations: readonly OperationProgress[];
  surface: QuickSurface;
  canOpenSidePanel: boolean;
  canRetry: (id: string) => boolean;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onOpenFile: (id: string) => void;
  onShowInFolder: (id: string) => void;
  onClearCompleted: () => void;
  onContinueInSidePanel?: ((op: OperationProgress) => void) | undefined;
  onClose: () => void;
}

export function DownloadsPanel({
  operations,
  surface,
  canOpenSidePanel,
  canRetry,
  onCancel,
  onRetry,
  onOpenFile,
  onShowInFolder,
  onClearCompleted,
  onContinueInSidePanel,
  onClose,
}: DownloadsPanelProps) {
  const [now, setNow] = useState(() => Date.now());
  const activeCount = operations.filter((op) =>
    isActiveOperationStage(op.stage),
  ).length;
  const hasTerminal = operations.some((op) =>
    isTerminalOperationStage(op.stage),
  );

  // Tick once per second only while active operations exist in Popup so the
  // 10-second "Continue in Side Panel" handoff prompt appears promptly.
  useEffect(() => {
    if (surface !== "popup" || activeCount === 0) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [surface, activeCount]);

  const visibleOps = surface === "popup" ? operations.slice(0, 8) : operations;

  return (
    <section
      aria-label={msg("downloadsTitle")}
      className="shrink-0 space-y-2 rounded-md border border-border bg-background p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="font-semibold">{msg("downloadsTitle")}</h2>
          {activeCount > 0 && (
            <span className="text-[11px] font-medium text-[#1186ce] tabular-nums">
              {msg("downloadsActiveCount", String(activeCount))}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {hasTerminal && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-1.5 text-[11px] text-muted"
              onClick={onClearCompleted}
            >
              <Trash2 size={12} aria-hidden="true" />
              {msg("downloadsClearCompleted")}
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            aria-label={msg("downloadsClose")}
            onClick={onClose}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {visibleOps.length === 0 ? (
        <p className="py-3 text-center text-[11px] text-muted">
          {msg("downloadsEmpty")}
        </p>
      ) : (
        <ul
          className={`space-y-2 overflow-y-auto pr-0.5 ${
            surface === "sidepanel" ? "max-h-80" : "max-h-56"
          }`}
        >
          {visibleOps.map((op) => {
            const active = isActiveOperationStage(op.stage);
            const percent = computeOperationPercent(op);
            const determinate = percent !== undefined;
            const showHandoff =
              surface === "popup" &&
              active &&
              canOpenSidePanel &&
              Boolean(onContinueInSidePanel) &&
              now - op.startedAt >= LONG_OPERATION_THRESHOLD_MS;

            const bytesText =
              op.completedBytes !== undefined &&
              op.totalBytes !== undefined &&
              op.totalBytes > 0
                ? `${formatAssetBytes(op.completedBytes)} / ${formatAssetBytes(op.totalBytes)}`
                : op.completedBytes !== undefined && op.completedBytes > 0
                  ? formatAssetBytes(op.completedBytes)
                  : "";

            const unitsText =
              op.unit &&
              op.totalUnits !== undefined &&
              op.totalUnits > 0 &&
              op.completedUnits !== undefined
                ? `${op.completedUnits} / ${op.totalUnits} ${msg(unitLabelKey(op.unit))}`
                : "";

            const rateText =
              active && op.transferRate
                ? formatTransferRate(op.transferRate)
                : "";
            const etaText =
              active && op.estimatedRemainingSeconds
                ? msg(
                    "operationEtaLeft",
                    formatRemainingSeconds(op.estimatedRemainingSeconds),
                  )
                : "";
            const rightMetrics = [rateText, etaText]
              .filter(Boolean)
              .join(" · ");
            const leftMetrics = [
              msg(operationStageLabelKey(op.stage)),
              unitsText || bytesText,
            ]
              .filter(Boolean)
              .join(" · ");

            return (
              <li
                key={op.id}
                className="space-y-1 rounded border border-border/70 p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="min-w-0 truncate font-medium"
                    title={op.name}
                  >
                    {op.name}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {determinate && (
                      <span className="text-[11px] font-medium tabular-nums">
                        {percent}%
                      </span>
                    )}
                    {active && op.cancellable && (
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-5"
                        aria-label={msg("cancelBatch")}
                        title={msg("cancelBatch")}
                        onClick={() => onCancel(op.id)}
                      >
                        <X size={12} aria-hidden="true" />
                      </Button>
                    )}
                    {op.retryable && canRetry(op.id) && (
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="size-5"
                        aria-label={msg("operationRetry")}
                        title={msg("operationRetry")}
                        onClick={() => onRetry(op.id)}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                      </Button>
                    )}
                    {op.stage === "completed" &&
                      op.browserDownloadId !== undefined && (
                        <>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="size-5"
                            aria-label={msg("operationOpenFile")}
                            title={msg("operationOpenFile")}
                            onClick={() => onOpenFile(op.id)}
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                          </Button>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="size-5"
                            aria-label={msg("operationShowInFolder")}
                            title={msg("operationShowInFolder")}
                            onClick={() => onShowInFolder(op.id)}
                          >
                            <FolderOpen size={12} aria-hidden="true" />
                          </Button>
                        </>
                      )}
                  </div>
                </div>

                {active && (
                  <div
                    role="progressbar"
                    aria-label={op.name}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={determinate ? percent : undefined}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-muted/40"
                  >
                    <div
                      className={`h-full rounded-full bg-[#1186ce] transition-[width] duration-200 ${
                        determinate ? "" : "w-1/3 animate-pulse"
                      }`}
                      style={determinate ? { width: `${percent}%` } : undefined}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted">
                  <span className="min-w-0 truncate">{leftMetrics}</span>
                  {rightMetrics && (
                    <span className="shrink-0 tabular-nums">
                      {rightMetrics}
                    </span>
                  )}
                </div>

                {op.error &&
                  (op.stage === "failed" || op.stage === "interrupted") && (
                    <p role="alert" className="text-[11px] text-destructive">
                      {msg(op.error)}
                    </p>
                  )}

                {showHandoff && onContinueInSidePanel && (
                  <div className="pt-0.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => onContinueInSidePanel(op)}
                    >
                      <PanelRight size={12} aria-hidden="true" />
                      {msg("operationContinueInSidePanel")}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
