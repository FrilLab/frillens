import { isProtectionBlocked } from "../../lib/video/security/media-policy";
import type { Asset } from "../../types/asset";
import { VideoPreview } from "../assets/video-preview";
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
  const { videoAsset, inspecting, inspectError, jobs, liveState, urlPolicy } =
    controller;
  if (!videoAsset) return null;

  const isStreaming =
    videoAsset.protocol === "hls" || videoAsset.protocol === "dash";
  const blocked = isProtectionBlocked(videoAsset.protectionStatus);
  const showMsePreview =
    !displayPreview &&
    isStreaming &&
    videoAsset.capabilities.canPreview &&
    !blocked;
  const showPanel =
    isStreaming ||
    blocked ||
    (videoAsset.protocol === "progressive" &&
      selected.format === "unknown" &&
      videoAsset.capabilities.canDirectDownload) ||
    jobs.some((j) => j.assetId === videoAsset.id);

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
        <p role="status" className="text-xs text-muted">
          {msg("videoErrorInvalidManifest")}
        </p>
      )}
      {showPanel && (
        <VideoDownloadPanel
          asset={videoAsset}
          jobs={jobs}
          initialSelection={controller.initialSelection}
          disabled={inspecting || Boolean(inspectError)}
          {...(liveState ? { liveState } : {})}
          onStartDownload={controller.startDownload}
          onCancelJob={controller.cancelJob}
          onRetryJob={controller.retryJob}
          onStartLiveRecording={controller.startLiveRecording}
          onStopLiveRecording={controller.stopLiveRecording}
        />
      )}
    </div>
  );
}
