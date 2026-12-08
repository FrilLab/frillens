import {
  Circle,
  Download,
  RotateCcw,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { formatAssetBytes } from "../../lib/assets/metadata";
import { deriveUserFacingDiagnosticState } from "../../lib/video/awareness/media-state";
import { downloadOutputFormat } from "../../lib/video/processing/codec-compat";
import { isProtectionBlocked } from "../../lib/video/security/media-policy";
import type {
  DownloadJob,
  DownloadJobOptions,
  LiveRecordingState,
  VideoAsset,
  VideoOutputMode,
} from "../../types/video";
import { Button } from "../ui/button";

function stageLabelKey(status: DownloadJob["status"]): string {
  switch (status) {
    case "preparing":
    case "queued":
      return "videoStagePreparing";
    case "downloading":
      return "videoStageDownloading";
    case "processing":
      return "videoStageProcessing";
    case "muxing":
      return "videoStageMuxing";
    case "finalizing":
      return "videoStageFinalizing";
    case "saving":
      return "videoStageSaving";
    case "completed":
      return "videoStageCompleted";
    case "cancelled":
      return "videoStageCancelled";
    case "interrupted":
      return "videoStageInterrupted";
    case "failed":
    case "paused":
      return "videoStageFailed";
  }
}

export interface VideoInitialSelection {
  variantId?: string | undefined;
  audioTrackId?: string | undefined;
  audioOnly?: boolean | undefined;
  videoOnly?: boolean | undefined;
  outputFormat?: string | undefined;
}

function selectionPayload(
  variantId: string | undefined,
  audioId: string,
): {
  variantId?: string | undefined;
  audioTrackId?: string | undefined;
  outputMode: VideoOutputMode;
} {
  if (audioId === "audio_only") {
    return {
      ...(variantId ? { variantId } : {}),
      outputMode: "audio_only",
    };
  }
  if (audioId === "video_only") {
    return {
      ...(variantId ? { variantId } : {}),
      outputMode: "video_only",
    };
  }
  return {
    ...(variantId ? { variantId } : {}),
    ...(audioId && audioId !== "original" ? { audioTrackId: audioId } : {}),
    outputMode: "original",
  };
}

export function VideoDownloadPanel({
  asset,
  jobs,
  liveState,
  initialSelection,
  disabled = false,
  onStartDownload,
  onCancelJob,
  onRetryJob,
  onRetryInspection,
  onSelectVariant,
  onSelectInspection,
  onStartLiveRecording,
  onStopLiveRecording,
}: {
  asset: VideoAsset;
  jobs: readonly DownloadJob[];
  liveState?: LiveRecordingState;
  initialSelection?: VideoInitialSelection | null | undefined;
  disabled?: boolean | undefined;
  onStartDownload: (options: DownloadJobOptions) => void;
  onCancelJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
  onRetryInspection?: (() => void) | undefined;
  onSelectVariant?: ((variantId: string) => void) | undefined;
  onSelectInspection?:
    | ((selection: {
        variantId?: string | undefined;
        audioTrackId?: string | undefined;
        outputMode: VideoOutputMode;
      }) => void)
    | undefined;
  onStartLiveRecording?: (options?: {
    variantId?: string | undefined;
    variantUrl?: string | undefined;
  }) => void;
  onStopLiveRecording?: () => void;
}) {
  const msg = (key: string) => chrome.i18n.getMessage(key) || key;
  const [selectedVariantId, setSelectedVariantId] = useState<string>(
    initialSelection?.variantId ?? asset.variants[0]?.id ?? "",
  );
  const [selectedAudioId, setSelectedAudioId] = useState<string>(
    initialSelection?.audioOnly
      ? "audio_only"
      : initialSelection?.videoOnly
        ? "video_only"
        : (initialSelection?.audioTrackId ?? "original"),
  );
  const [missingRestoredVariant, setMissingRestoredVariant] = useState(false);

  useEffect(() => {
    if (!initialSelection) {
      setMissingRestoredVariant(false);
      return;
    }
    if (initialSelection.variantId) {
      if (asset.variants.length > 0) {
        const exists = asset.variants.some(
          (v) => v.id === initialSelection.variantId,
        );
        if (exists) {
          setSelectedVariantId(initialSelection.variantId);
          setMissingRestoredVariant(false);
        } else {
          setMissingRestoredVariant(true);
        }
      }
    }
    if (initialSelection.audioOnly) {
      setSelectedAudioId("audio_only");
    } else if (initialSelection.videoOnly) {
      setSelectedAudioId("video_only");
    } else if (initialSelection.audioTrackId) {
      setSelectedAudioId(initialSelection.audioTrackId);
    }
  }, [initialSelection, asset.variants]);

  const blocked =
    isProtectionBlocked(asset.protectionStatus) ||
    Boolean(asset.manifestInspection?.protectionDependentTags?.length);
  const diagnosticState = asset.evidence
    ? deriveUserFacingDiagnosticState(asset.evidence, {
        manifestInspection: asset.manifestInspection,
      })
    : null;
  const manifestFailureKey = asset.manifestInspection?.childFailureMessageKey;
  const manifestFailureRecoverable = Boolean(
    asset.manifestInspection?.childFailureRecoverable,
  );
  const selectedVariant = useMemo(
    () =>
      asset.variants.find((v) => v.id === selectedVariantId) ??
      asset.variants[0],
    [asset.variants, selectedVariantId],
  );

  const availableAudioTracks = asset.audioTracks.filter(
    (track) =>
      asset.protocol !== "hls" ||
      track.groupId === selectedVariant?.audioGroupId,
  );
  const missingAudioTrack =
    !["original", "video_only", "audio_only"].includes(selectedAudioId) &&
    !availableAudioTracks.some((track) => track.id === selectedAudioId);

  const streaming = asset.protocol === "hls" || asset.protocol === "dash";
  const outputFormat = downloadOutputFormat(
    asset.protocol,
    selectedAudioId === "audio_only",
  );

  const assetJobs = useMemo(
    () => jobs.filter((j) => j.assetId === asset.id),
    [jobs, asset.id],
  );

  if (blocked) {
    return (
      <div className="flex items-center gap-2 rounded-sm border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
        <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
        <span>{msg("videoProtectedNotice")}</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-sm border border-border p-2.5 text-xs">
      {(missingRestoredVariant || missingAudioTrack) && (
        <p
          role="status"
          className="text-[11px] text-amber-600 dark:text-amber-400"
        >
          {msg("videoErrorExpired")}
        </p>
      )}
      {asset.variants.length > 1 && (
        <label className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{msg("videoQuality")}</span>
          <select
            className="rounded-sm border border-border bg-background px-2 py-1 text-xs"
            value={selectedVariant?.id ?? ""}
            onChange={(e) => {
              const nextId = e.target.value;
              setSelectedVariantId(nextId);
              let nextAudioId = selectedAudioId;
              if (
                asset.protocol === "hls" &&
                !["original", "video_only", "audio_only"].includes(
                  selectedAudioId,
                )
              ) {
                const nextVariant = asset.variants.find((v) => v.id === nextId);
                const audioStillValid = asset.audioTracks.some(
                  (t) =>
                    t.id === selectedAudioId &&
                    t.groupId === nextVariant?.audioGroupId,
                );
                if (!audioStillValid) {
                  nextAudioId = "original";
                  setSelectedAudioId("original");
                }
              }
              if (streaming) {
                if (onSelectInspection) {
                  onSelectInspection(selectionPayload(nextId, nextAudioId));
                } else if (asset.protocol === "hls") {
                  onSelectVariant?.(nextId);
                }
              }
            }}
          >
            {asset.variants.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
                {v.frameRate ? ` · ${Math.round(v.frameRate)}fps` : ""}
                {v.estimatedBytes
                  ? ` · ~${formatAssetBytes(v.estimatedBytes)}`
                  : ""}
              </option>
            ))}
          </select>
        </label>
      )}

      {streaming && !asset.isLive && (
        <label className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">
            {msg("videoAudioTrack")}
          </span>
          <select
            className="rounded-sm border border-border bg-background px-2 py-1 text-xs"
            value={selectedAudioId}
            onChange={(e) => {
              const nextAudioId = e.target.value;
              setSelectedAudioId(nextAudioId);
              if (streaming) {
                onSelectInspection?.(
                  selectionPayload(
                    selectedVariant?.id ?? selectedVariantId,
                    nextAudioId,
                  ),
                );
              }
            }}
          >
            <option value="original">{msg("videoAudioOriginal")}</option>
            {missingAudioTrack && (
              <option value={selectedAudioId} disabled>
                {msg("videoErrorExpired")}
              </option>
            )}
            {availableAudioTracks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
                {t.language ? ` (${t.language})` : ""}
              </option>
            ))}
            <option value="video_only">{msg("videoOnlyOption")}</option>
            {asset.capabilities.canExtractAudio && (
              <option value="audio_only">{msg("videoAudioOnlyOption")}</option>
            )}
          </select>
        </label>
      )}

      {!asset.isLive && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">
            {msg("videoOutputFormat")}
          </span>
          <span>
            {outputFormat === "audio" ? "M4A" : outputFormat.toUpperCase()}
          </span>
        </div>
      )}

      {manifestFailureKey && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-sm border border-border bg-muted/40 px-2 py-1.5 text-[11px] text-muted-foreground"
        >
          <span>{msg(manifestFailureKey)}</span>
          {manifestFailureRecoverable && onRetryInspection && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onRetryInspection}
              aria-label={msg("retry")}
            >
              <RotateCcw className="size-3" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}

      {asset.evidence && (
        <div className="flex flex-col gap-1 text-[11px] text-muted-foreground">
          {diagnosticState && (
            <div className="flex items-center justify-between gap-2">
              <span>{msg("mediaDiagnosticLabel")}</span>
              <span>{msg(`mediaState_${diagnosticState}`)}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span>
              {msg("mediaPlaybackLabel")}:{" "}
              {msg(`mediaPlayback_${asset.evidence.playback.kind}`)}
              {asset.evidence.playback.confidence === "advisory"
                ? ` (${msg("mediaConfidenceAdvisory")})`
                : ""}
            </span>
            <span>
              {msg("mediaTransportLabel")}:{" "}
              {msg(`mediaTransport_${asset.evidence.transport.kind}`)}
              {asset.evidence.transport.confidence === "advisory"
                ? ` (${msg("mediaConfidenceAdvisory")})`
                : ""}
            </span>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 pt-1">
        {asset.isLive && asset.capabilities.canRecordLive ? (
          liveState?.status === "recording" ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full"
              onClick={onStopLiveRecording}
            >
              <Square className="size-3.5" aria-hidden="true" />
              <span>
                {msg("videoRecordingStop")} (
                {Math.floor(liveState.recordedDuration)}s ·{" "}
                {formatAssetBytes(liveState.downloadedBytes)})
              </span>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={
                disabled ||
                missingRestoredVariant ||
                liveState?.status === "stopping" ||
                liveState?.status === "finalizing"
              }
              onClick={() =>
                onStartLiveRecording?.({
                  variantId: selectedVariant?.id,
                  variantUrl: selectedVariant?.url,
                })
              }
            >
              <Circle className="size-3.5 fill-current" aria-hidden="true" />
              <span>{msg("videoRecordingStart")}</span>
            </Button>
          )
        ) : (
          <Button
            type="button"
            size="sm"
            className="w-full"
            disabled={
              disabled ||
              missingRestoredVariant ||
              missingAudioTrack ||
              asset.manifestInspection?.processingSupported === false ||
              (!streaming &&
                (selectedAudioId === "audio_only" ||
                  selectedAudioId === "video_only")) ||
              (asset.protocol !== "progressive" &&
                !asset.capabilities.canStreamDownload)
            }
            onClick={() =>
              onStartDownload({
                variantId: selectedVariant?.id,
                audioTrackId:
                  selectedAudioId !== "original" &&
                  selectedAudioId !== "video_only" &&
                  selectedAudioId !== "audio_only"
                    ? selectedAudioId
                    : undefined,
                videoOnly: selectedAudioId === "video_only",
                audioOnly: selectedAudioId === "audio_only",
                outputFormat,
              })
            }
          >
            <Download className="size-3.5" aria-hidden="true" />
            <span>{msg("downloadAsset")}</span>
          </Button>
        )}
      </div>

      {assetJobs.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-border pt-2">
          {assetJobs.slice(0, 3).map((job) => {
            const hasDeterminate =
              (job.totalSegments &&
                job.totalSegments > 0 &&
                job.completedSegments !== undefined) ||
              (job.totalBytes && job.totalBytes > 0);
            const rawPercent =
              job.totalSegments && job.completedSegments !== undefined
                ? Math.round((job.completedSegments / job.totalSegments) * 100)
                : job.totalBytes
                  ? Math.round((job.downloadedBytes / job.totalBytes) * 100)
                  : undefined;
            // Never report 100% before muxing/finalizing/saving finishes
            const percent =
              job.status === "completed"
                ? 100
                : rawPercent !== undefined
                  ? Math.min(99, rawPercent)
                  : undefined;

            const isActive =
              job.status === "queued" ||
              job.status === "preparing" ||
              job.status === "downloading" ||
              job.status === "processing" ||
              job.status === "muxing" ||
              job.status === "finalizing" ||
              job.status === "saving";

            return (
              <div key={job.id} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{job.filename}</span>
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-muted-foreground">
                      {msg(stageLabelKey(job.status))}
                      {percent !== undefined ? ` · ${percent}%` : ""}
                    </span>
                    {isActive && job.cancellable !== false && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onCancelJob(job.id)}
                        aria-label={msg("cancel")}
                      >
                        <X className="size-3" aria-hidden="true" />
                      </Button>
                    )}
                    {(job.status === "failed" ||
                      job.status === "interrupted") && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onRetryJob(job.id)}
                        aria-label={msg("retry")}
                      >
                        <RotateCcw className="size-3" aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                </div>
                {isActive && (
                  <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full bg-foreground transition-all ${hasDeterminate ? "" : "w-1/3 animate-pulse"}`}
                      style={
                        percent !== undefined
                          ? { width: `${percent}%` }
                          : undefined
                      }
                    />
                  </div>
                )}
                {job.error && (
                  <p className="text-[11px] text-destructive">
                    {msg(job.error.messageKey)}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
