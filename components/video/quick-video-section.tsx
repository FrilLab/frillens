import { RotateCcw } from "lucide-react";
import { deriveUserFacingDiagnosticState } from "../../lib/video/awareness/media-state";
import { isProtectionBlocked } from "../../lib/video/security/media-policy";
import type { Asset } from "../../types/asset";
import { VideoPreview } from "../assets/video-preview";
import { Button } from "../ui/button";
import type { VideoDownloadController } from "./use-video-download-controller";
import { VideoDownloadPanel } from "./video-download-panel";

export function QuickVideoSection({
  selected,
  displayPreview,
  controller,
  onDimensions,
  onPreviewError,
}: {
  selected: Asset;
  displayPreview: string | null | undefined;
  controller: VideoDownloadController;
  onDimensions: (dimensions: string) => void;
  onPreviewError: () => void;
}) {
  const {
    videoAsset,
    inspecting,
    selectionStale,
    inspectError,
    jobs,
    liveState,
    urlPolicy,
  } = controller;
  if (!videoAsset) return null;

  const isStreaming =
    videoAsset.protocol === "hls" || videoAsset.protocol === "dash";
  const blocked =
    isProtectionBlocked(videoAsset.protectionStatus) ||
    Boolean(videoAsset.manifestInspection?.protectionDependentTags?.length);
  const showMsePreview =
    !displayPreview &&
    isStreaming &&
    !selectionStale &&
    videoAsset.capabilities.canPreview &&
    !blocked;
  const showPanel =
    isStreaming ||
    blocked ||
    (videoAsset.protocol === "progressive" &&
      selected.format === "unknown" &&
      videoAsset.capabilities.canDirectDownload) ||
    jobs.some((j) => j.assetId === videoAsset.id);

  const diagnosticState = videoAsset.evidence
    ? deriveUserFacingDiagnosticState(videoAsset.evidence, {
        manifestInspection: videoAsset.manifestInspection,
      })
    : null;

  const msg = (key: string) => chrome.i18n.getMessage(key) || key;

  return (
    <div className="flex w-full flex-col gap-2">
      {showMsePreview && (
        <VideoPreview
          key={`mse:${videoAsset.id}:${videoAsset.variants.length}`}
          streamAsset={videoAsset}
          urlPolicy={urlPolicy}
          sourceVideoId={videoAsset.id}
          filename={selected.name}
          onDimensions={onDimensions}
          onError={onPreviewError}
        />
      )}
      {inspecting && (
        <p role="status" className="text-xs text-muted">
          {msg("previewLoading")}
        </p>
      )}
      {inspectError && !inspecting && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-sm border border-border px-2.5 py-1.5 text-xs text-muted-foreground"
        >
          <span>{msg(inspectError.messageKey)}</span>
          {inspectError.recoverable && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={controller.retryInspection}
              aria-label={msg("retry")}
            >
              <RotateCcw className="size-3" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
      {!showPanel && videoAsset.evidence && (
        <div className="flex flex-col gap-1 rounded-sm border border-border px-2.5 py-2 text-[11px] text-muted-foreground">
          {diagnosticState && (
            <div className="flex items-center justify-between gap-2">
              <span>{msg("mediaDiagnosticLabel")}</span>
              <span className="font-medium text-foreground">
                {msg(`mediaState_${diagnosticState}`)}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span>
              {msg("mediaPlaybackLabel")}:{" "}
              {msg(`mediaPlayback_${videoAsset.evidence.playback.kind}`)}
              {videoAsset.evidence.playback.confidence === "advisory"
                ? ` (${msg("mediaConfidenceAdvisory")})`
                : ""}
            </span>
            <span>
              {msg("mediaTransportLabel")}:{" "}
              {msg(`mediaTransport_${videoAsset.evidence.transport.kind}`)}
              {videoAsset.evidence.transport.confidence === "advisory"
                ? ` (${msg("mediaConfidenceAdvisory")})`
                : ""}
            </span>
          </div>
        </div>
      )}
      {showPanel && (
        <VideoDownloadPanel
          asset={videoAsset}
          jobs={jobs}
          initialSelection={controller.initialSelection}
          disabled={inspecting || selectionStale || Boolean(inspectError)}
          {...(liveState ? { liveState } : {})}
          onStartDownload={controller.startDownload}
          onCancelJob={controller.cancelJob}
          onRetryJob={controller.retryJob}
          onRetryInspection={controller.retryInspection}
          onSelectVariant={controller.inspectVariant}
          onSelectInspection={controller.inspectSelection}
          onStartLiveRecording={controller.startLiveRecording}
          onStopLiveRecording={controller.stopLiveRecording}
        />
      )}
    </div>
  );
}
