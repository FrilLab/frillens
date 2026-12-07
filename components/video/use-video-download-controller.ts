import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PopupSession } from "../../lib/assets/popup";
import type { OperationClient } from "../../lib/runtime/operation-client";
import { videoJobToOperationProgress } from "../../lib/runtime/operation-progress";
import type {
  QuickOperationRequest,
  QuickSurface,
} from "../../lib/runtime/quick-operation";
import {
  buildBaseVideoAsset,
  inspectVideoAssetManifest,
  isVideoDownloadEligible,
  resolveAssetVideoUrl,
} from "../../lib/video/adapters/quick-video-manifest";
import { VideoDownloadManager } from "../../lib/video/download/download-manager";
import { LiveStreamRecorder } from "../../lib/video/download/live-recorder";
import {
  sanitizeVideoFilename,
  type UrlPolicyOptions,
} from "../../lib/video/security/media-policy";
import { disposeVideoWorker } from "../../lib/video/workers/video-worker-client";
import type { Asset } from "../../types/asset";
import type {
  DownloadJob,
  DownloadJobOptions,
  LiveRecordingState,
  VideoAsset,
} from "../../types/video";

function triggerBlobDownload(blob: Blob, filename: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    if (typeof chrome !== "undefined" && chrome.downloads?.download) {
      chrome.downloads.download(
        { url: objectUrl, filename, saveAs: false },
        (downloadId) => {
          const err = chrome.runtime?.lastError?.message;
          setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
          if (err || typeof downloadId !== "number") {
            reject(new Error(err || "download_failed"));
            return;
          }
          resolve(downloadId);
        },
      );
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    resolve(0);
  });
}

function isLocalhostOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export interface UseVideoDownloadControllerParams {
  enabled: boolean;
  surface: QuickSurface;
  selected: Asset | null;
  assets: readonly Asset[];
  session: PopupSession | null;
  operationClient: OperationClient;
  routeOperation: (
    request: QuickOperationRequest,
    proceed: () => void,
    contextFailure?: boolean,
  ) => boolean;
}

export interface VideoDownloadController {
  videoAsset: VideoAsset | null;
  inspecting: boolean;
  inspectError: string | null;
  jobs: readonly DownloadJob[];
  liveState: LiveRecordingState | undefined;
  urlPolicy: UrlPolicyOptions;
  startDownload: (options: DownloadJobOptions) => void;
  cancelJob: (jobId: string) => void;
  retryJob: (jobId: string) => void;
  startLiveRecording: () => void;
  stopLiveRecording: () => void;
  disposeAll: () => void;
}

export function useVideoDownloadController({
  enabled,
  surface,
  selected,
  assets,
  session,
  operationClient,
  routeOperation,
}: UseVideoDownloadControllerParams): VideoDownloadController {
  const scope = session?.documentScope() ?? null;
  const resolveSourceUrl = useCallback(
    (asset: Asset) =>
      resolveAssetVideoUrl(
        asset,
        session?.sourceDetails(asset)?.url,
        session?.sourceIdentity(asset.id),
      ),
    [session],
  );
  const [jobs, setJobs] = useState<readonly DownloadJob[]>([]);
  const [liveState, setLiveState] = useState<LiveRecordingState | undefined>(
    undefined,
  );
  const [enrichedAsset, setEnrichedAsset] = useState<VideoAsset | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);

  const managerRef = useRef<VideoDownloadManager | null>(null);
  const recorderRef = useRef<LiveStreamRecorder | null>(null);
  const manifestCacheRef = useRef<Map<string, VideoAsset>>(new Map());
  const syncedJobStatesRef = useRef<Map<string, string>>(new Map());
  const jobAssetsRef = useRef<
    Map<string, { asset: VideoAsset; options: DownloadJobOptions }>
  >(new Map());

  const urlPolicy = useMemo<UrlPolicyOptions>(
    () => ({
      allowLocalhost: isLocalhostOrigin(scope?.origin),
    }),
    [scope?.origin],
  );

  // Maintain one view-owned VideoDownloadManager per document scope.
  useEffect(() => {
    const manager = new VideoDownloadManager({
      urlPolicy,
      saveBlob: async (blob, filename) =>
        await triggerBlobDownload(blob, sanitizeVideoFilename(filename, "mp4")),
    });
    managerRef.current = manager;
    syncedJobStatesRef.current.clear();

    const unsubscribe = manager.subscribe((nextJobs) => {
      setJobs(nextJobs);
      for (const job of nextJobs) {
        const signature = `${job.status}:${job.downloadedBytes}:${job.completedSegments ?? 0}:${job.browserDownloadId ?? ""}:${job.error?.code ?? ""}`;
        if (syncedJobStatesRef.current.get(job.id) === signature) continue;
        syncedJobStatesRef.current.set(job.id, signature);

        const op = videoJobToOperationProgress(job);
        const existing = operationClient.get(job.id);
        const jobEntry = jobAssetsRef.current.get(job.id);

        if (!existing) {
          operationClient.start({
            id: job.id,
            name: op.name,
            kind: op.kind,
            stage: op.stage,
            surface,
            ...(op.tabId !== undefined ? { tabId: op.tabId } : {}),
            ...(op.totalBytes !== undefined
              ? { totalBytes: op.totalBytes }
              : {}),
            ...(op.totalUnits !== undefined
              ? { totalUnits: op.totalUnits }
              : {}),
            ...(op.unit !== undefined ? { unit: op.unit } : {}),
            cancellable: op.cancellable,
            onCancel: () => {
              void manager.cancel(job.id);
            },
            ...(jobEntry
              ? {
                  onRetry: () => {
                    void manager.retry(
                      job.id,
                      jobEntry.asset,
                      jobEntry.options,
                    );
                  },
                }
              : {}),
          });
        }

        operationClient.update(
          job.id,
          {
            stage: op.stage,
            completedBytes: op.completedBytes,
            ...(op.totalBytes !== undefined
              ? { totalBytes: op.totalBytes }
              : {}),
            ...(op.completedUnits !== undefined
              ? { completedUnits: op.completedUnits }
              : {}),
            ...(op.totalUnits !== undefined
              ? { totalUnits: op.totalUnits }
              : {}),
            ...(op.progress !== undefined ? { progress: op.progress } : {}),
            ...(op.transferRate !== undefined
              ? { transferRate: op.transferRate }
              : {}),
            ...(op.estimatedRemainingSeconds !== undefined
              ? { estimatedRemainingSeconds: op.estimatedRemainingSeconds }
              : {}),
            cancellable: op.cancellable,
            retryable: op.retryable,
            ...(op.error ? { error: op.error } : {}),
          },
          true,
        );

        if (
          job.browserDownloadId !== undefined &&
          existing?.browserDownloadId !== job.browserDownloadId
        ) {
          void operationClient.attachBrowserDownload(
            job.id,
            job.browserDownloadId,
          );
        }
      }
    });

    return () => {
      unsubscribe();
      for (const job of manager.listJobs()) {
        if (
          job.status === "queued" ||
          job.status === "preparing" ||
          job.status === "downloading" ||
          job.status === "processing" ||
          job.status === "muxing" ||
          job.status === "finalizing" ||
          job.status === "saving"
        ) {
          void manager.cancel(job.id);
        }
      }
      if (recorderRef.current) {
        recorderRef.current.abort();
        recorderRef.current = null;
        setLiveState(undefined);
      }
      managerRef.current = null;
      manifestCacheRef.current.clear();
      jobAssetsRef.current.clear();
      disposeVideoWorker();
    };
  }, [operationClient, surface, urlPolicy]);

  // Clear active video work when Quick mode is turned OFF.
  useEffect(() => {
    if (!enabled) {
      manifestCacheRef.current.clear();
      setEnrichedAsset(null);
      setInspectError(null);
      if (recorderRef.current) {
        recorderRef.current.abort();
        recorderRef.current = null;
        setLiveState(undefined);
      }
    }
  }, [enabled]);

  const baseVideoAsset = useMemo<VideoAsset | null>(() => {
    if (!enabled || !selected || !scope) return null;
    const resolvedUrl = resolveSourceUrl(selected);
    if (!isVideoDownloadEligible(selected, resolvedUrl)) return null;
    return buildBaseVideoAsset({
      asset: selected,
      allAssets: assets,
      tabId: scope.tabId,
      pageUrl: scope.href,
      origin: scope.origin,
      resolveSourceUrl,
    });
  }, [enabled, selected, assets, scope, resolveSourceUrl]);

  // Lazily inspect HLS/DASH manifests when a streaming asset is selected.
  useEffect(() => {
    if (!baseVideoAsset) {
      setEnrichedAsset(null);
      setInspecting(false);
      setInspectError(null);
      return;
    }

    if (
      baseVideoAsset.protocol !== "hls" &&
      baseVideoAsset.protocol !== "dash"
    ) {
      setEnrichedAsset(baseVideoAsset);
      setInspecting(false);
      setInspectError(null);
      return;
    }

    const cacheKey = `${scope?.origin ?? ""}|${scope?.generation ?? 0}|${baseVideoAsset.manifestUrl ?? baseVideoAsset.sourceUrl ?? baseVideoAsset.id}`;
    const cached = manifestCacheRef.current.get(cacheKey);
    if (cached) {
      setEnrichedAsset(cached);
      setInspecting(false);
      setInspectError(null);
      return;
    }

    const controller = new AbortController();
    setEnrichedAsset(baseVideoAsset);
    setInspecting(true);
    setInspectError(null);

    void inspectVideoAssetManifest(baseVideoAsset, {
      signal: controller.signal,
      urlPolicy,
    })
      .then((inspected) => {
        if (controller.signal.aborted) return;
        manifestCacheRef.current.set(cacheKey, inspected);
        setEnrichedAsset(inspected);
        setInspecting(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setInspecting(false);
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code: unknown }).code)
            : "manifest_inspect_failed";
        setInspectError(code);
      });

    return () => {
      controller.abort();
    };
  }, [baseVideoAsset, scope?.origin, scope?.generation, urlPolicy]);

  const activeAsset = enrichedAsset ?? baseVideoAsset;

  const startDownload = useCallback(
    (options: DownloadJobOptions) => {
      const manager = managerRef.current;
      if (!manager || !activeAsset || !selected) return;

      const execute = () => {
        const job = manager.enqueue(activeAsset, options);
        jobAssetsRef.current.set(job.id, { asset: activeAsset, options });
      };

      const opType =
        activeAsset.protocol === "hls"
          ? "hls-download"
          : activeAsset.protocol === "dash"
            ? "dash-download"
            : "video-download";

      const routed = routeOperation(
        {
          operation: opType,
          assetIds: [selected.id],
          knownBytes:
            activeAsset.metadata.fileSize ??
            activeAsset.variants[0]?.estimatedBytes ??
            0,
          needsFile: false,
          exportConfig: {
            ...(options.variantId ? { variantId: options.variantId } : {}),
            ...(options.audioTrackId
              ? { audioTrackId: options.audioTrackId }
              : {}),
            ...(options.outputFormat
              ? { outputFormat: options.outputFormat }
              : {}),
            filename: activeAsset.filename,
          },
        },
        execute,
      );

      if (!routed) {
        execute();
      }
    },
    [activeAsset, selected, routeOperation],
  );

  const cancelJob = useCallback((jobId: string) => {
    void managerRef.current?.cancel(jobId);
  }, []);

  const retryJob = useCallback((jobId: string) => {
    const entry = jobAssetsRef.current.get(jobId);
    if (!entry) return;
    managerRef.current?.retry(jobId, entry.asset, entry.options);
  }, []);

  const startLiveRecording = useCallback(() => {
    if (!activeAsset || !selected || !activeAsset.capabilities.canRecordLive) {
      return;
    }
    const playlistUrl = activeAsset.manifestUrl ?? activeAsset.sourceUrl;
    if (!playlistUrl) return;

    const execute = () => {
      if (recorderRef.current) {
        recorderRef.current.abort();
      }
      const recorder = new LiveStreamRecorder(activeAsset, {
        urlPolicy,
        onStateChange: (nextState) => {
          setLiveState(nextState);
          const stage =
            nextState.status === "recording"
              ? "downloading"
              : nextState.status === "stopping" ||
                  nextState.status === "finalizing"
                ? "saving"
                : nextState.status === "completed"
                  ? "completed"
                  : nextState.status === "interrupted"
                    ? "interrupted"
                    : nextState.status === "failed"
                      ? "failed"
                      : "preparing";

          operationClient.update(
            nextState.id,
            {
              stage,
              completedBytes: nextState.downloadedBytes,
              completedUnits: nextState.segmentCount,
              ...(nextState.transferRate > 0
                ? { transferRate: nextState.transferRate }
                : {}),
              cancellable:
                nextState.status === "recording" ||
                nextState.status === "stopping" ||
                nextState.status === "finalizing",
              retryable: false,
              ...(nextState.error?.messageKey
                ? { error: nextState.error.messageKey }
                : {}),
            },
            true,
          );
        },
      });
      recorderRef.current = recorder;
      const recordingId = recorder.getState().id;
      operationClient.start({
        id: recordingId,
        name: activeAsset.filename,
        kind: "live-recording",
        stage: "preparing",
        surface,
        ...(activeAsset.tabId !== undefined
          ? { tabId: activeAsset.tabId }
          : {}),
        unit: "segments",
        cancellable: true,
        onCancel: () => recorder.abort(),
      });

      void recorder
        .start(playlistUrl)
        .then(async (blob) => {
          if (blob && blob.size > 0) {
            const filename = sanitizeVideoFilename(
              `${activeAsset.title}-live`,
              "mp4",
            );
            await triggerBlobDownload(blob, filename);
          }
        })
        .catch(() => {});
    };

    const routed = routeOperation(
      {
        operation: "live-recording",
        assetIds: [selected.id],
        knownBytes: 0,
        needsFile: false,
        exportConfig: { filename: activeAsset.filename },
      },
      execute,
    );

    if (!routed) {
      execute();
    }
  }, [
    activeAsset,
    selected,
    surface,
    urlPolicy,
    operationClient,
    routeOperation,
  ]);

  const stopLiveRecording = useCallback(() => {
    recorderRef.current?.stop();
  }, []);

  const disposeAll = useCallback(() => {
    const manager = managerRef.current;
    if (manager) {
      for (const job of manager.listJobs()) {
        if (
          job.status === "queued" ||
          job.status === "preparing" ||
          job.status === "downloading" ||
          job.status === "processing" ||
          job.status === "muxing" ||
          job.status === "finalizing" ||
          job.status === "saving"
        ) {
          void manager.cancel(job.id);
        }
      }
    }
    if (recorderRef.current) {
      recorderRef.current.abort();
      recorderRef.current = null;
      setLiveState(undefined);
    }
    disposeVideoWorker();
  }, []);

  return {
    videoAsset: activeAsset,
    inspecting,
    inspectError,
    jobs,
    liveState,
    urlPolicy,
    startDownload,
    cancelJob,
    retryJob,
    startLiveRecording,
    stopLiveRecording,
    disposeAll,
  };
}

export { resolveAssetVideoUrl };
