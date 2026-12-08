import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  chooseFileDestination,
  FileDestinationError,
  supportsFileDestination,
} from "../../lib/assets/file-destination";
import { waitForDownloadCompletion } from "../../lib/assets/native-download";
import type { PopupSession } from "../../lib/assets/popup";
import type { OperationClient } from "../../lib/runtime/operation-client";
import { videoJobToOperationProgress } from "../../lib/runtime/operation-progress";
import type {
  QuickDocumentScope,
  QuickHandoffExportConfig,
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
  createVideoError,
  isProtectionBlocked,
  sanitizeVideoFilename,
  type UrlPolicyOptions,
} from "../../lib/video/security/media-policy";
import { disposeVideoWorker } from "../../lib/video/workers/video-worker-client";
import type { Asset } from "../../types/asset";
import { isTerminalOperationStage } from "../../types/operation";
import type {
  DownloadJob,
  DownloadJobOptions,
  LiveRecordingState,
  VideoAsset,
  VideoDownloadError,
  VideoOutputMode,
} from "../../types/video";
import type { VideoInitialSelection } from "./video-download-panel";

const MAX_MANIFEST_CACHE_ENTRIES = 32;

function documentScopeKey(scope: QuickDocumentScope | null): string {
  if (!scope) return "none";
  return `${scope.tabId}|${scope.windowId}|${scope.documentId ?? ""}|${scope.generation}|${scope.origin}|${scope.href}`;
}

function buildDocumentAuthorizedOrigins(
  scope: QuickDocumentScope | null,
  session: PopupSession | null,
): ReadonlySet<string> | undefined {
  if (!scope) return undefined;
  const origins = new Set<string>([scope.origin]);
  if (session) {
    for (const rawUrl of session.observedUrls()) {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          origins.add(parsed.origin);
        }
      } catch {
        // Ignore unparseable entries
      }
    }
  }
  return origins;
}

async function saveLiveBlobWithLifecycle(
  blob: Blob,
  filename: string,
  signal: AbortSignal,
  onDownloadId: (id: number) => void,
): Promise<void> {
  signal.throwIfAborted();
  const objectUrl = URL.createObjectURL(blob);
  try {
    if (typeof chrome !== "undefined" && chrome.downloads?.download) {
      const downloadId = await chrome.downloads.download({
        url: objectUrl,
        filename,
        conflictAction: "uniquify",
      });
      if (signal.aborted) {
        void chrome.downloads.cancel(downloadId).catch(() => {});
        signal.throwIfAborted();
      }
      onDownloadId(downloadId);
      if (
        typeof chrome.downloads.onChanged !== "undefined" &&
        typeof chrome.downloads.search === "function"
      ) {
        await waitForDownloadCompletion(downloadId, signal);
      }
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.click();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export interface UseVideoDownloadControllerParams {
  enabled: boolean;
  surface: QuickSurface;
  selected: Asset | null;
  assets: readonly Asset[];
  session: PopupSession | null;
  operationClient: OperationClient;
  restoredExportConfig?: QuickHandoffExportConfig | null | undefined;
  routeOperation: (
    request: QuickOperationRequest,
    proceed: () => void,
    contextFailure?: boolean,
  ) => boolean;
}

export interface RequestedVideoSelection {
  variantId?: string | undefined;
  audioTrackId?: string | undefined;
  outputMode: VideoOutputMode;
}

function selectionFromRestoredConfig(
  restoredExportConfig?: QuickHandoffExportConfig | null | undefined,
): RequestedVideoSelection {
  if (!restoredExportConfig) {
    return { outputMode: "original" };
  }
  const outputMode: VideoOutputMode = restoredExportConfig.audioOnly
    ? "audio_only"
    : restoredExportConfig.videoOnly
      ? "video_only"
      : "original";
  return {
    ...(restoredExportConfig.variantId
      ? { variantId: restoredExportConfig.variantId }
      : {}),
    ...(outputMode === "original" && restoredExportConfig.audioTrackId
      ? { audioTrackId: restoredExportConfig.audioTrackId }
      : {}),
    outputMode,
  };
}

function videoSelectionKey(sel: RequestedVideoSelection): string {
  return `${sel.variantId ?? ""}|${sel.audioTrackId ?? ""}|${sel.outputMode}`;
}

export interface VideoDownloadController {
  videoAsset: VideoAsset | null;
  inspecting: boolean;
  selectionStale: boolean;
  inspectError: VideoDownloadError | null;
  jobs: readonly DownloadJob[];
  liveState: LiveRecordingState | undefined;
  urlPolicy: UrlPolicyOptions;
  initialSelection: VideoInitialSelection | null;
  startDownload: (options: DownloadJobOptions) => void;
  cancelJob: (jobId: string) => void;
  retryJob: (jobId: string) => void;
  retryInspection: () => void;
  inspectVariant: (variantId: string) => void;
  inspectSelection: (selection: RequestedVideoSelection) => void;
  startLiveRecording: (options?: {
    variantId?: string | undefined;
    variantUrl?: string | undefined;
  }) => void;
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
  restoredExportConfig,
  routeOperation,
}: UseVideoDownloadControllerParams): VideoDownloadController {
  const scope = session?.documentScope() ?? null;
  const scopeKey = documentScopeKey(scope);
  const resolveSourceUrl = useCallback(
    (asset: Asset) =>
      resolveAssetVideoUrl(
        asset,
        session?.sourceDetails(asset)?.url,
        session?.sourceIdentity(asset.id),
      ),
    [session],
  );
  const resolveElementId = useCallback(
    (asset: Asset) => {
      const identity = session?.sourceIdentity(asset.id);
      if (identity?.startsWith("media-element:")) {
        return identity.slice("media-element:".length);
      }
      return undefined;
    },
    [session],
  );

  const [jobs, setJobs] = useState<readonly DownloadJob[]>([]);
  const [liveState, setLiveState] = useState<LiveRecordingState | undefined>(
    undefined,
  );
  const [enrichedEntry, setEnrichedEntry] = useState<{
    assetId: number;
    revision: number | undefined;
    scopeKey: string;
    selectionKey: string;
    video: VideoAsset;
  } | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<VideoDownloadError | null>(
    null,
  );
  const [inspectNonce, setInspectNonce] = useState(0);
  const [requestedSelection, setRequestedSelection] =
    useState<RequestedVideoSelection>(() =>
      selectionFromRestoredConfig(restoredExportConfig),
    );

  const managerRef = useRef<VideoDownloadManager | null>(null);
  const recorderRef = useRef<LiveStreamRecorder | null>(null);
  const liveSaveAbortRef = useRef<AbortController | null>(null);
  const manifestCacheRef = useRef<Map<string, VideoAsset>>(new Map());
  const manifestTextCacheRef = useRef<Map<string, string>>(new Map());
  const syncedJobStatesRef = useRef<Map<string, string>>(new Map());
  const jobAssetsRef = useRef<
    Map<
      string,
      { asset: VideoAsset; options: DownloadJobOptions; scopeKey: string }
    >
  >(new Map());

  const urlPolicy = useMemo<UrlPolicyOptions>(
    () => ({
      isOriginAuthorized: (origin) => {
        const current = session?.documentScope() ?? null;
        if (!current || documentScopeKey(current) !== scopeKey) return false;
        return (
          buildDocumentAuthorizedOrigins(current, session)?.has(origin) ?? false
        );
      },
    }),
    [scopeKey, session],
  );

  const assetsRef = useRef<readonly Asset[]>(assets);
  assetsRef.current = assets;

  const retryJob = useCallback(
    (jobId: string) => {
      const manager = managerRef.current;
      const entry = jobAssetsRef.current.get(jobId);
      if (!manager || !entry || entry.scopeKey !== scopeKey || !scope) return;
      // Re-check live protection status before retrying; never trust stale retry context.
      const liveAssets = assetsRef.current;
      const linkedIds = entry.asset.linkedAssetIds;
      const nowProtected = linkedIds.some((linkedId) => {
        const current = liveAssets.find((a) => a.id === linkedId);
        return !current || current.mediaStatus === "protected";
      });
      if (nowProtected || isProtectionBlocked(entry.asset.protectionStatus)) {
        manager.blockAsset(entry.asset.id, "late_protection_detected");
        jobAssetsRef.current.delete(jobId);
        operationClient.releaseRetry(jobId);
        return;
      }
      void (async () => {
        try {
          if (session) {
            await session.assertCurrentDocument(
              scope,
              new AbortController().signal,
            );
          }
          if (managerRef.current !== manager) return;
          const retried = manager.retry(
            jobId,
            entry.asset,
            entry.options,
            undefined,
            (job) => jobAssetsRef.current.set(job.id, entry),
          );
          if (retried) {
            jobAssetsRef.current.delete(jobId);
            const previous = operationClient.get(jobId);
            if (previous) {
              operationClient.update(
                jobId,
                { stage: previous.stage, retryable: false },
                true,
              );
            }
          }
        } catch {
          // Stale document scope; refuse retry.
        }
      })();
    },
    [operationClient, scopeKey, scope, session],
  );

  // Maintain one view-owned VideoDownloadManager strictly bound to the full document scope.
  useEffect(() => {
    if (!enabled || !scope) return;
    const manager = new VideoDownloadManager({
      urlPolicy,
      persistToSession: false,
    });
    managerRef.current = manager;
    syncedJobStatesRef.current.clear();

    const unsubscribe = manager.subscribe((nextJobs) => {
      setJobs(nextJobs);
      const retained = new Set(nextJobs.map((job) => job.id));
      for (const id of syncedJobStatesRef.current.keys()) {
        if (retained.has(id)) continue;
        syncedJobStatesRef.current.delete(id);
        jobAssetsRef.current.delete(id);
        operationClient.releaseRetry(id);
      }
      for (const job of nextJobs) {
        if (manager.getJob(job.id) !== job) continue;
        if (job.status === "completed") {
          jobAssetsRef.current.delete(job.id);
          operationClient.releaseRetry(job.id);
        }
        const signature = `${job.status}:${job.downloadedBytes}:${job.completedSegments ?? 0}:${job.browserDownloadId ?? ""}:${job.error?.code ?? ""}:${job.cancellable ?? true}`;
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
            ...(jobEntry ? { onRetry: () => retryJob(job.id) } : {}),
          });
        }

        if (
          job.browserDownloadId !== undefined &&
          existing?.browserDownloadId !== job.browserDownloadId
        ) {
          void operationClient.attachBrowserDownload(
            job.id,
            job.browserDownloadId,
          );
        }

        operationClient.update(
          job.id,
          {
            name: op.name,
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
      }
    });

    // Clearing terminal history in either view also clears the matching
    // view-owned download records and their retry context.
    let previousTerminal = new Set<string>();
    const unsubscribeOperations = operationClient.subscribe((operations) => {
      const retained = new Set(operations.map((op) => op.id));
      const removed = new Set(
        [...previousTerminal].filter((id) => !retained.has(id)),
      );
      previousTerminal = new Set(
        operations
          .filter((op) => isTerminalOperationStage(op.stage))
          .map((op) => op.id),
      );
      if (removed.size > 0) manager.clearCompleted(removed);
    });

    return () => {
      unsubscribeOperations();
      manager.dispose();
      unsubscribe();
      for (const id of jobAssetsRef.current.keys()) {
        operationClient.releaseRetry(id);
      }
      if (recorderRef.current) {
        recorderRef.current.abort();
        recorderRef.current = null;
        setLiveState(undefined);
      }
      liveSaveAbortRef.current?.abort();
      liveSaveAbortRef.current = null;
      managerRef.current = null;
      manifestCacheRef.current.clear();
      jobAssetsRef.current.clear();
      setEnrichedEntry(null);
      disposeVideoWorker();
    };
  }, [enabled, operationClient, retryJob, surface, urlPolicy, scope]);

  // Invalidate cached manifests and block queued/active jobs when late EME
  // protection arrives for any asset in the current document.
  useEffect(() => {
    const protectedIds = new Set(
      assets.filter((a) => a.mediaStatus === "protected").map((a) => a.id),
    );
    if (protectedIds.size === 0) return;
    const manager = managerRef.current;
    for (const [cacheKey, cached] of manifestCacheRef.current) {
      if (cached.linkedAssetIds.some((id) => protectedIds.has(id))) {
        manifestCacheRef.current.delete(cacheKey);
        manifestTextCacheRef.current.clear();
      }
    }
    for (const [jobId, entry] of jobAssetsRef.current) {
      if (entry.asset.linkedAssetIds.some((id) => protectedIds.has(id))) {
        manager?.blockAsset(entry.asset.id, "late_protection_detected");
        jobAssetsRef.current.delete(jobId);
        operationClient.releaseRetry(jobId);
      }
    }
  }, [assets, operationClient]);

  // Clear active video work when Quick mode is turned OFF.
  useEffect(() => {
    if (!enabled) {
      manifestCacheRef.current.clear();
      manifestTextCacheRef.current.clear();
      setEnrichedEntry(null);
      setInspectError(null);
      if (recorderRef.current) {
        recorderRef.current.abort();
        recorderRef.current = null;
        setLiveState(undefined);
      }
      liveSaveAbortRef.current?.abort();
      liveSaveAbortRef.current = null;
      setJobs([]);
    }
  }, [enabled]);

  const baseVideoAsset = useMemo<VideoAsset | null>(() => {
    if (!enabled || !selected || !scope) return null;
    const resolvedUrl = resolveSourceUrl(selected);
    const isMediaDiagnosticOnly =
      (selected.category === "video" || selected.category === "audio") &&
      (selected.mediaStatus === "unresolved_stream" ||
        Boolean(selected.mediaPlaybackHint));
    if (
      !isVideoDownloadEligible(selected, resolvedUrl) &&
      !isMediaDiagnosticOnly
    ) {
      return null;
    }
    return buildBaseVideoAsset({
      asset: selected,
      allAssets: assets,
      tabId: scope.tabId,
      windowId: scope.windowId,
      frameId: 0,
      documentId: scope.documentId,
      generation: scope.generation,
      pageUrl: scope.href,
      origin: scope.origin,
      resolveSourceUrl,
      resolveElementId,
    });
  }, [enabled, selected, assets, scope, resolveSourceUrl, resolveElementId]);

  const selectedId = selected?.id;
  const restoredVariantId = restoredExportConfig?.variantId;
  const restoredAudioTrackId = restoredExportConfig?.audioTrackId;
  const restoredAudioOnly = restoredExportConfig?.audioOnly;
  const restoredVideoOnly = restoredExportConfig?.videoOnly;

  // Clear scope-bound manifest text cache on document/navigation changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scopeKey intentionally invalidates cache
  useEffect(() => {
    manifestTextCacheRef.current.clear();
  }, [scopeKey]);

  // Bind selection to restored Side Panel handoff config or reset when switching assets.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset selection when switching assets or handoff config
  useEffect(() => {
    setRequestedSelection(
      selectionFromRestoredConfig({
        ...(restoredVariantId !== undefined
          ? { variantId: restoredVariantId }
          : {}),
        ...(restoredAudioTrackId !== undefined
          ? { audioTrackId: restoredAudioTrackId }
          : {}),
        ...(restoredAudioOnly !== undefined
          ? { audioOnly: restoredAudioOnly }
          : {}),
        ...(restoredVideoOnly !== undefined
          ? { videoOnly: restoredVideoOnly }
          : {}),
      }),
    );
  }, [
    selectedId,
    scopeKey,
    restoredVariantId,
    restoredAudioTrackId,
    restoredAudioOnly,
    restoredVideoOnly,
  ]);

  const selectionKey = videoSelectionKey(requestedSelection);

  const retryInspection = useCallback(() => {
    if (baseVideoAsset) {
      const cacheKey = `${scopeKey}|${baseVideoAsset.manifestUrl ?? baseVideoAsset.sourceUrl ?? baseVideoAsset.id}|${selectionKey}`;
      manifestCacheRef.current.delete(cacheKey);
    }
    manifestTextCacheRef.current.clear();
    setInspectNonce((n) => n + 1);
  }, [baseVideoAsset, scopeKey, selectionKey]);

  const inspectSelection = useCallback((next: RequestedVideoSelection) => {
    setRequestedSelection((prev) =>
      videoSelectionKey(prev) === videoSelectionKey(next) ? prev : next,
    );
  }, []);

  const inspectVariant = useCallback((variantId: string) => {
    setRequestedSelection((prev) =>
      prev.variantId === variantId ? prev : { ...prev, variantId },
    );
  }, []);

  // Lazily inspect HLS/DASH manifests or ambiguous HTTP candidates when selected.
  // biome-ignore lint/correctness/useExhaustiveDependencies: inspectNonce intentionally triggers explicit user retry
  useEffect(() => {
    if (!baseVideoAsset || !selected || !scope) {
      setEnrichedEntry(null);
      setInspecting(false);
      setInspectError(null);
      return;
    }

    const selId = selected.id;
    const selRev = selected.revision;
    const isProgressiveNeedsPrefixCheck =
      baseVideoAsset.protocol === "progressive" &&
      !isProtectionBlocked(baseVideoAsset.protectionStatus) &&
      Boolean(
        baseVideoAsset.sourceUrl && /^https?:/i.test(baseVideoAsset.sourceUrl),
      ) &&
      (selected.observedMime === "application/octet-stream" ||
        selected.status === "export_restricted" ||
        selected.status === "invalid_svg" ||
        selected.status === "rendering_failed");

    const canLazyResolve =
      baseVideoAsset.protocol === "hls" ||
      baseVideoAsset.protocol === "dash" ||
      (baseVideoAsset.protocol === "unknown" &&
        !isProtectionBlocked(baseVideoAsset.protectionStatus) &&
        Boolean(
          baseVideoAsset.sourceUrl &&
            /^https?:/i.test(baseVideoAsset.sourceUrl),
        )) ||
      isProgressiveNeedsPrefixCheck;

    if (!canLazyResolve) {
      setEnrichedEntry({
        assetId: selId,
        revision: selRev,
        scopeKey,
        selectionKey,
        video: baseVideoAsset,
      });
      setInspecting(false);
      setInspectError(null);
      return;
    }

    const cacheKey = `${scopeKey}|${baseVideoAsset.manifestUrl ?? baseVideoAsset.sourceUrl ?? baseVideoAsset.id}|${selectionKey}`;
    const cached = manifestCacheRef.current.get(cacheKey);
    if (
      cached &&
      !cached.isLive &&
      !cached.manifestInspection?.childFailureCode &&
      (!isProtectionBlocked(baseVideoAsset.protectionStatus) ||
        isProtectionBlocked(cached.protectionStatus))
    ) {
      setEnrichedEntry({
        assetId: selId,
        revision: selRev,
        scopeKey,
        selectionKey,
        video: cached,
      });
      setInspecting(false);
      setInspectError(null);
      return;
    }

    const controller = new AbortController();
    // Keep previously parsed variants/audio options visible while switching selections
    // on the same asset, while `selectionStale` strictly disables actions until fresh
    // inspection completes.
    setEnrichedEntry((prev) =>
      prev &&
      prev.assetId === selId &&
      prev.revision === selRev &&
      prev.scopeKey === scopeKey
        ? prev
        : {
            assetId: selId,
            revision: selRev,
            scopeKey,
            selectionKey: "__pending__",
            video: baseVideoAsset,
          },
    );
    setInspecting(true);
    setInspectError(null);

    void (async () => {
      try {
        if (session) {
          await session.assertCurrentDocument(scope, controller.signal);
        }
        const inspected = await inspectVideoAssetManifest(baseVideoAsset, {
          signal: controller.signal,
          urlPolicy,
          selectedVariantId: requestedSelection.variantId,
          selectedAudioTrackId: requestedSelection.audioTrackId,
          outputMode: requestedSelection.outputMode,
          allowPrefixResolution: isProgressiveNeedsPrefixCheck,
          manifestTextCache: manifestTextCacheRef.current,
        });
        if (controller.signal.aborted) return;
        if (session) {
          await session.assertCurrentDocument(scope, controller.signal);
        }
        if (controller.signal.aborted) return;

        // Never cache live playlists or failed/incomplete child inspections.
        if (
          !inspected.isLive &&
          !inspected.manifestInspection?.childFailureCode &&
          inspected.validationStatus !== "invalid"
        ) {
          if (manifestCacheRef.current.size >= MAX_MANIFEST_CACHE_ENTRIES) {
            const oldest = manifestCacheRef.current.keys().next().value;
            if (oldest !== undefined) manifestCacheRef.current.delete(oldest);
          }
          manifestCacheRef.current.set(cacheKey, inspected);
        }
        setEnrichedEntry({
          assetId: selId,
          revision: selRev,
          scopeKey,
          selectionKey,
          video: inspected,
        });
        setInspecting(false);
      } catch (err: unknown) {
        if (controller.signal.aborted) return;
        setInspecting(false);
        const videoErr: VideoDownloadError =
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          "messageKey" in err
            ? (err as VideoDownloadError)
            : createVideoError(
                "NETWORK_ERROR",
                "manifest_inspect_failed",
                true,
              );
        setInspectError(videoErr);
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    baseVideoAsset,
    selected,
    scope,
    scopeKey,
    session,
    urlPolicy,
    inspectNonce,
    requestedSelection,
    selectionKey,
  ]);

  // Prevent stale enriched VideoAsset from leaking onto a newly selected asset.
  const activeAsset = useMemo<VideoAsset | null>(() => {
    if (!selected || !baseVideoAsset) return null;
    if (isProtectionBlocked(baseVideoAsset.protectionStatus)) {
      return baseVideoAsset;
    }
    if (
      enrichedEntry &&
      enrichedEntry.assetId === selected.id &&
      enrichedEntry.revision === selected.revision &&
      enrichedEntry.scopeKey === scopeKey
    ) {
      return enrichedEntry.video;
    }
    return baseVideoAsset;
  }, [selected, baseVideoAsset, enrichedEntry, scopeKey]);

  const selectionStale = useMemo<boolean>(() => {
    if (!activeAsset || !selected) return false;
    if (isProtectionBlocked(activeAsset.protectionStatus)) return false;
    if (activeAsset.protocol !== "hls" && activeAsset.protocol !== "dash") {
      return false;
    }
    return (
      !enrichedEntry ||
      enrichedEntry.assetId !== selected.id ||
      enrichedEntry.revision !== selected.revision ||
      enrichedEntry.scopeKey !== scopeKey ||
      enrichedEntry.selectionKey !== selectionKey
    );
  }, [activeAsset, selected, enrichedEntry, scopeKey, selectionKey]);

  const initialSelection = useMemo<VideoInitialSelection | null>(() => {
    if (!restoredExportConfig) return null;
    if (
      !restoredExportConfig.variantId &&
      !restoredExportConfig.audioTrackId &&
      restoredExportConfig.audioOnly === undefined &&
      restoredExportConfig.videoOnly === undefined &&
      !restoredExportConfig.outputFormat
    ) {
      return null;
    }
    return {
      variantId: restoredExportConfig.variantId,
      audioTrackId: restoredExportConfig.audioTrackId,
      audioOnly: restoredExportConfig.audioOnly,
      videoOnly: restoredExportConfig.videoOnly,
      outputFormat: restoredExportConfig.outputFormat,
    };
  }, [restoredExportConfig]);

  const startDownload = useCallback(
    (options: DownloadJobOptions) => {
      const manager = managerRef.current;
      if (
        !manager ||
        !activeAsset ||
        !selected ||
        !scope ||
        inspecting ||
        selectionStale ||
        inspectError ||
        selected.mediaStatus === "protected" ||
        isProtectionBlocked(activeAsset.protectionStatus)
      ) {
        return;
      }

      const isStreaming =
        activeAsset.protocol === "hls" || activeAsset.protocol === "dash";
      if (
        isStreaming
          ? !activeAsset.capabilities.canStreamDownload
          : !activeAsset.capabilities.canDirectDownload
      ) {
        return;
      }
      const ext = options.audioOnly ? "m4a" : "mp4";
      const suggestedName = sanitizeVideoFilename(
        activeAsset.filename.replace(/\.[^.]+$/, ""),
        ext,
      );

      const execute = (fileHandle?: FileSystemFileHandle) => {
        void (async () => {
          try {
            if (session) {
              await session.assertCurrentDocument(
                scope,
                new AbortController().signal,
              );
            }
          } catch {
            return;
          }
          if (managerRef.current !== manager) return;
          manager.enqueue(activeAsset, options, fileHandle, (job) => {
            jobAssetsRef.current.set(job.id, {
              asset: activeAsset,
              options,
              scopeKey,
            });
          });
        })();
      };

      const startWithOptionalPicker = () => {
        if (
          isStreaming &&
          surface === "sidepanel" &&
          supportsFileDestination()
        ) {
          void chooseFileDestination(
            suggestedName,
            options.audioOnly
              ? { "audio/mp4": [".m4a"] }
              : { "video/mp4": [".mp4"] },
          )
            .then((handle) => {
              execute(handle ?? undefined);
            })
            .catch((err: unknown) => {
              if (err instanceof DOMException && err.name === "AbortError") {
                return;
              }
              if (
                err instanceof FileDestinationError &&
                err.stage === "context"
              ) {
                execute(undefined);
                return;
              }
              execute(undefined);
            });
          return;
        }
        execute(undefined);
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
            ...(options.audioOnly ? { audioOnly: true } : {}),
            ...(options.videoOnly ? { videoOnly: true } : {}),
            ...(options.outputFormat
              ? { outputFormat: options.outputFormat }
              : {}),
            filename: suggestedName,
          },
        },
        startWithOptionalPicker,
      );

      if (!routed) {
        startWithOptionalPicker();
      }
    },
    [
      activeAsset,
      selected,
      scope,
      scopeKey,
      session,
      routeOperation,
      surface,
      inspecting,
      selectionStale,
      inspectError,
    ],
  );

  const cancelJob = useCallback((jobId: string) => {
    void managerRef.current?.cancel(jobId);
  }, []);

  const startLiveRecording = useCallback(
    (liveOptions?: {
      variantId?: string | undefined;
      variantUrl?: string | undefined;
    }) => {
      const manager = managerRef.current;
      if (
        !manager ||
        !activeAsset ||
        !selected ||
        !scope ||
        inspecting ||
        selectionStale ||
        inspectError ||
        !activeAsset.capabilities.canRecordLive
      ) {
        return;
      }
      const playlistUrl = activeAsset.manifestUrl ?? activeAsset.sourceUrl;
      if (!playlistUrl) return;
      const selectedVariantUrl =
        liveOptions?.variantUrl ??
        (liveOptions?.variantId
          ? activeAsset.variants.find((v) => v.id === liveOptions.variantId)
              ?.url
          : undefined);

      const liveFilename = sanitizeVideoFilename(
        `${activeAsset.title}-live`,
        "mp4",
      );

      const execute = (fileHandle?: FileSystemFileHandle) => {
        if (managerRef.current !== manager) return;
        if (recorderRef.current) {
          recorderRef.current.abort();
        }
        liveSaveAbortRef.current?.abort();
        const saveController = new AbortController();
        liveSaveAbortRef.current = saveController;

        const recorder = new LiveStreamRecorder(activeAsset, {
          urlPolicy,
          fileHandle,
          onStateChange: (nextState) => {
            setLiveState(nextState);
            // Keep live recording in "saving" when mux completes; terminal "completed"
            // is only reported after Chrome confirms the final file download.
            const stage =
              nextState.status === "recording"
                ? "downloading"
                : nextState.status === "stopping" ||
                    nextState.status === "finalizing" ||
                    nextState.status === "completed"
                  ? "saving"
                  : nextState.status === "cancelled"
                    ? "cancelled"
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
                  nextState.cancellable !== false &&
                  (nextState.status === "recording" ||
                    nextState.status === "stopping" ||
                    nextState.status === "finalizing" ||
                    nextState.status === "ready"),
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
          name: sanitizeVideoFilename(`${activeAsset.title}-live`, "mp4"),
          kind: "live-recording",
          stage: "preparing",
          surface,
          ...(activeAsset.tabId !== undefined
            ? { tabId: activeAsset.tabId }
            : {}),
          unit: "segments",
          cancellable: true,
          onCancel: () => {
            recorder.abort();
            saveController.abort();
          },
        });

        void (async () => {
          try {
            if (session) {
              await session.assertCurrentDocument(scope, saveController.signal);
            }
            const blob = await recorder.start(playlistUrl, selectedVariantUrl);
            const finalState = recorder.getState();
            if (finalState.status === "cancelled") {
              operationClient.update(
                recordingId,
                { stage: "cancelled", cancellable: false },
                true,
              );
              return;
            }
            if (finalState.status !== "completed") {
              operationClient.update(
                recordingId,
                {
                  stage:
                    finalState.status === "failed" ? "failed" : "interrupted",
                  cancellable: false,
                  error:
                    finalState.error?.messageKey ??
                    "videoErrorDownloadInterrupted",
                },
                true,
              );
              return;
            }
            if (fileHandle) {
              const finalBytes = finalState.downloadedBytes;
              operationClient.complete(recordingId, {
                completedBytes: finalBytes,
                totalBytes: finalBytes,
              });
              return;
            }
            if (!blob || blob.size === 0) {
              operationClient.update(
                recordingId,
                {
                  stage: "interrupted",
                  cancellable: false,
                  error: "videoErrorDownloadInterrupted",
                },
                true,
              );
              return;
            }
            try {
              operationClient.update(
                recordingId,
                { stage: "saving", cancellable: true },
                true,
              );
              await saveLiveBlobWithLifecycle(
                blob,
                liveFilename,
                saveController.signal,
                (dlId) => {
                  void operationClient.attachBrowserDownload(recordingId, dlId);
                },
              );
              operationClient.complete(recordingId, {
                completedBytes: blob.size,
                totalBytes: blob.size,
              });
            } finally {
              await recorder.cleanup();
            }
          } catch (err: unknown) {
            if (saveController.signal.aborted) {
              operationClient.update(
                recordingId,
                { stage: "cancelled", cancellable: false },
                true,
              );
              return;
            }
            const message =
              typeof err === "object" && err !== null && "messageKey" in err
                ? String((err as { messageKey: unknown }).messageKey)
                : "videoErrorDownloadInterrupted";
            operationClient.fail(recordingId, message, false);
          }
        })();
      };

      const startLiveWithOptionalPicker = () => {
        if (surface === "sidepanel" && supportsFileDestination()) {
          void chooseFileDestination(liveFilename, { "video/mp4": [".mp4"] })
            .then((handle) => execute(handle ?? undefined))
            .catch((err: unknown) => {
              if (err instanceof DOMException && err.name === "AbortError") {
                return;
              }
              execute(undefined);
            });
          return;
        }
        execute(undefined);
      };

      const routed = routeOperation(
        {
          operation: "live-recording",
          assetIds: [selected.id],
          knownBytes: 0,
          needsFile: false,
          exportConfig: {
            filename: liveFilename,
            ...(liveOptions?.variantId
              ? { variantId: liveOptions.variantId }
              : {}),
          },
        },
        startLiveWithOptionalPicker,
      );

      if (!routed) {
        startLiveWithOptionalPicker();
      }
    },
    [
      activeAsset,
      inspecting,
      selectionStale,
      inspectError,
      selected,
      scope,
      session,
      surface,
      urlPolicy,
      operationClient,
      routeOperation,
    ],
  );

  const stopLiveRecording = useCallback(() => {
    recorderRef.current?.stop();
  }, []);

  const disposeAll = useCallback(() => {
    const manager = managerRef.current;
    managerRef.current = null;
    manager?.dispose();
    if (recorderRef.current) {
      recorderRef.current.abort();
      recorderRef.current = null;
      setLiveState(undefined);
    }
    liveSaveAbortRef.current?.abort();
    liveSaveAbortRef.current = null;
    disposeVideoWorker();
  }, []);

  return {
    videoAsset: activeAsset,
    inspecting,
    selectionStale,
    inspectError,
    jobs,
    liveState,
    urlPolicy,
    initialSelection,
    startDownload,
    cancelJob,
    retryJob,
    retryInspection,
    inspectVariant,
    inspectSelection,
    startLiveRecording,
    stopLiveRecording,
    disposeAll,
  };
}

export { resolveAssetVideoUrl };
