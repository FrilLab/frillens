import type {
  DownloadJob,
  DownloadJobOptions,
  DownloadJobStatus,
  VideoAsset,
  VideoDownloadError,
} from "../../../types/video";
import {
  TransferRateTracker,
  waitForDownloadCompletion,
} from "../adapters/asset-bridge";
import {
  containerFileExtension,
  downloadOutputFormat,
  evaluateCodecCompatibility,
} from "../processing/codec-compat";
import {
  assertMediaDownloadAllowed,
  createVideoError,
  DEFAULT_VIDEO_BUDGET,
  sanitizeVideoFilename,
  type UrlPolicyOptions,
} from "../security/media-policy";
import { createStreamingMediaSink } from "../storage/streaming-file-writer";

const JOBS_STORAGE_KEY = "frillens-video-download-jobs-v1";
const MAX_PERSISTED_JOBS = 50;

function isTerminalJob(job: DownloadJob): boolean {
  return (
    job.status === "completed" ||
    job.status === "cancelled" ||
    job.status === "failed" ||
    job.status === "interrupted"
  );
}

export type DownloadJobListener = (jobs: readonly DownloadJob[]) => void;

export interface DownloadManagerOptions {
  maxConcurrent?: number;
  urlPolicy?: UrlPolicyOptions;
  /** Disable legacy standalone session persistence when OperationCoordinator owns user-facing records. */
  persistToSession?: boolean;
  /** Optional custom file saver for environments/tests without chrome.downloads */
  saveBlob?: (blob: Blob, filename: string) => Promise<number | undefined>;
  /** Optional custom native URL downloader */
  downloadNativeUrl?: (url: string, filename: string) => Promise<number>;
}

function isDownloadError(err: unknown): err is VideoDownloadError {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    "messageKey" in err
  );
}

/**
 * View-owned persistent video download manager.
 *
 * - Enforces media security & protection policies inside the service layer.
 * - Uses native chrome.downloads for direct progressive URLs (never buffering
 *   entire progressive videos into an ArrayBuffer).
 * - Uses streaming OPFS/FileSystemWritableFileStream pipelines for HLS & DASH.
 * - Persists only job metadata (never media payloads) in chrome.storage.session
 *   and reconciles browser download IDs after restart.
 */
export class VideoDownloadManager {
  private readonly jobs = new Map<string, DownloadJob>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly pendingQueue: Array<{
    jobId: string;
    asset: VideoAsset;
    options: DownloadJobOptions;
    fileHandle?: FileSystemFileHandle | undefined;
  }> = [];
  private activeCount = 0;
  private disposed = false;
  private readonly committing = new Set<string>();
  private readonly blockedAssets = new Set<string>();
  private readonly maxConcurrent: number;
  private readonly listeners = new Set<DownloadJobListener>();
  private readonly urlPolicy: UrlPolicyOptions;
  private readonly persistToSession: boolean;
  private readonly saveBlobImpl?: DownloadManagerOptions["saveBlob"];
  private readonly downloadNativeUrlImpl?: DownloadManagerOptions["downloadNativeUrl"];

  constructor(options: DownloadManagerOptions = {}) {
    this.maxConcurrent = Math.max(
      1,
      options.maxConcurrent ?? DEFAULT_VIDEO_BUDGET.maxConcurrentDownloads,
    );
    this.urlPolicy = options.urlPolicy ?? {};
    this.persistToSession = options.persistToSession ?? true;
    this.saveBlobImpl = options.saveBlob;
    this.downloadNativeUrlImpl = options.downloadNativeUrl;
  }

  subscribe(listener: DownloadJobListener): () => void {
    this.listeners.add(listener);
    listener(this.listJobs());
    return () => {
      this.listeners.delete(listener);
    };
  }

  listJobs(): DownloadJob[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  getJob(jobId: string): DownloadJob | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * Restores persisted job metadata from chrome.storage.session and reconciles
   * active jobs after a view/service-worker restart.
   */
  async restoreAndReconcile(): Promise<void> {
    if (typeof chrome === "undefined" || !chrome.storage?.session) return;
    try {
      const stored = await chrome.storage.session.get(JOBS_STORAGE_KEY);
      const rawJobs = stored[JOBS_STORAGE_KEY];
      if (!Array.isArray(rawJobs)) return;

      for (const item of rawJobs) {
        if (!item || typeof item !== "object" || typeof item.id !== "string") {
          continue;
        }
        const job = item as DownloadJob;
        // Reconcile in-flight jobs that cannot safely resume after restart
        if (
          job.status === "queued" ||
          job.status === "preparing" ||
          job.status === "downloading" ||
          job.status === "processing" ||
          job.status === "muxing" ||
          job.status === "finalizing" ||
          job.status === "saving"
        ) {
          if (job.browserDownloadId !== undefined && chrome.downloads?.search) {
            const [dl] = await chrome.downloads
              .search({ id: job.browserDownloadId })
              .catch(() => []);
            if (dl?.state === "complete") {
              job.status = "completed";
              job.downloadedBytes = dl.bytesReceived || job.downloadedBytes;
              if (dl.totalBytes > 0) job.totalBytes = dl.totalBytes;
            } else if (dl?.state === "interrupted") {
              job.status = "interrupted";
              job.error = createVideoError(
                "DOWNLOAD_INTERRUPTED",
                dl.error ?? "browser_download_interrupted",
                true,
              );
            } else if (!dl) {
              job.status = "interrupted";
              job.error = createVideoError(
                "DOWNLOAD_INTERRUPTED",
                "download_record_missing",
                true,
              );
            }
          } else {
            // Streaming job was interrupted by view/worker termination
            job.status = "interrupted";
            job.error = createVideoError(
              "DOWNLOAD_INTERRUPTED",
              "session_restarted",
              true,
            );
          }
        }
        this.jobs.set(job.id, job);
      }
      this.notify();
    } catch {
      // Ignore storage read errors
    }
  }

  enqueue(
    asset: VideoAsset,
    options: DownloadJobOptions = {},
    fileHandle?: FileSystemFileHandle,
    onCreated?: (job: DownloadJob) => void,
  ): DownloadJob {
    if (this.disposed) throw new Error("Video download manager disposed");
    const targetUrl =
      asset.protocol === "hls" || asset.protocol === "dash"
        ? (asset.manifestUrl ?? asset.sourceUrl ?? "")
        : options.variantId
          ? (asset.variants.find((v) => v.id === options.variantId)?.url ??
            asset.sourceUrl ??
            "")
          : (asset.sourceUrl ?? "");

    // Enforce policy at the service layer before queuing
    const policy = this.blockedAssets.has(asset.id)
      ? ({
          ok: false,
          error: createVideoError(
            "PROTECTED_MEDIA",
            "late_protection_detected",
          ),
        } as const)
      : assertMediaDownloadAllowed(
          targetUrl,
          asset.protectionStatus,
          asset.pageUrl,
          this.urlPolicy,
        );

    const variant = options.variantId
      ? asset.variants.find((v) => v.id === options.variantId)
      : asset.variants[0];
    const audioTrack = options.audioTrackId
      ? asset.audioTracks.find((t) => t.id === options.audioTrackId)
      : asset.audioTracks[0];

    const compat = evaluateCodecCompatibility({
      container: asset.container,
      videoCodec: variant?.videoCodec ?? asset.metadata.videoCodec,
      audioCodec:
        audioTrack?.codec ?? variant?.audioCodec ?? asset.metadata.audioCodec,
      audioOnly: options.audioOnly,
    });

    const outputFormat = downloadOutputFormat(
      asset.protocol,
      options.audioOnly,
    );
    const streaming = asset.protocol === "hls" || asset.protocol === "dash";
    const optionError =
      (options.audioOnly && options.videoOnly) ||
      (!streaming && (options.audioOnly || options.videoOnly)) ||
      (options.outputFormat !== undefined &&
        options.outputFormat !== outputFormat)
        ? createVideoError(
            "UNSUPPORTED_CONTAINER",
            "unsupported_download_output",
          )
        : undefined;
    const error = policy.ok ? optionError : policy.error;
    const knownProgressiveExt = containerFileExtension(asset.container);
    const filename = sanitizeVideoFilename(
      options.filename || asset.title || asset.filename,
      streaming
        ? options.audioOnly
          ? "m4a"
          : "mp4"
        : (knownProgressiveExt ??
            asset.filename.match(/\.([a-z0-9]{1,8})$/i)?.[1] ??
            compat.recommendedExtension),
    );

    const now = Date.now();
    const id = `vdl-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

    const job: DownloadJob = {
      id,
      assetId: asset.id,
      tabId: asset.tabId,
      status: error ? "failed" : "queued",
      protocol: asset.protocol,
      filename,
      outputFormat,
      variantLabel: variant?.label,
      audioTrackLabel: options.videoOnly ? undefined : audioTrack?.label,
      downloadedBytes: 0,
      totalBytes:
        asset.protocol === "progressive"
          ? asset.fileSize
          : variant?.estimatedBytes,
      canPause: asset.protocol === "progressive",
      canResume: asset.protocol === "progressive",
      createdAt: now,
      updatedAt: now,
      ...(error ? { error } : {}),
    };

    this.jobs.set(id, job);
    onCreated?.(job);
    this.notify();
    if (this.persistToSession) {
      void this.persist();
    }

    if (!error) {
      this.pendingQueue.push({ jobId: id, asset, options, fileHandle });
      this.pump();
    }

    return job;
  }

  /**
   * Blocks an asset when late protection evidence (e.g. EME encrypted event or
   * mediaKeys) arrives after initial discovery. Cancels queued/active jobs and
   * prevents future retries or enqueues for this asset.
   */
  blockAsset(assetId: string, reason = "late_protection_detected"): void {
    this.blockedAssets.add(assetId);
    for (let i = this.pendingQueue.length - 1; i >= 0; i--) {
      const queued = this.pendingQueue[i];
      if (queued && queued.asset.id === assetId) {
        this.pendingQueue.splice(i, 1);
        this.updateJob(queued.jobId, {
          status: "failed",
          error: createVideoError("PROTECTED_MEDIA", reason),
        });
      }
    }
    for (const job of this.jobs.values()) {
      if (job.assetId !== assetId || isTerminalJob(job)) continue;
      if (this.committing.has(job.id)) continue;
      const controller = this.controllers.get(job.id);
      if (controller) {
        controller.abort();
        this.controllers.delete(job.id);
      }
      this.updateJob(job.id, {
        status: "failed",
        error: createVideoError("PROTECTED_MEDIA", reason),
      });
    }
  }

  cancel(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || this.committing.has(jobId)) return;
    const queueIdx = this.pendingQueue.findIndex(
      (item) => item.jobId === jobId,
    );
    if (queueIdx >= 0) {
      this.pendingQueue.splice(queueIdx, 1);
    }
    const controller = this.controllers.get(jobId);
    if (controller) {
      controller.abort();
      this.controllers.delete(jobId);
    }
    if (
      job.browserDownloadId !== undefined &&
      typeof chrome !== "undefined" &&
      chrome.downloads?.cancel
    ) {
      void chrome.downloads.cancel(job.browserDownloadId).catch(() => {});
    }
    if (job.status !== "completed") {
      this.updateJob(jobId, { status: "cancelled" });
    }
  }

  retry(
    jobId: string,
    asset: VideoAsset,
    options: DownloadJobOptions = {},
    fileHandle?: FileSystemFileHandle,
    onCreated?: (job: DownloadJob) => void,
  ): DownloadJob | null {
    if (this.disposed) return null;
    const existing = this.jobs.get(jobId);
    if (
      !existing ||
      (existing.status !== "failed" &&
        existing.status !== "interrupted" &&
        existing.status !== "cancelled")
    ) {
      return null;
    }
    this.jobs.delete(jobId);
    return this.enqueue(asset, options, fileHandle, onCreated);
  }

  clearCompleted(ids?: ReadonlySet<string>): void {
    let changed = false;
    for (const [id, job] of this.jobs) {
      if (isTerminalJob(job) && (!ids || ids.has(id))) {
        this.jobs.delete(id);
        changed = true;
      }
    }
    if (!changed) return;
    this.notify();
    if (this.persistToSession) {
      void this.persist();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingQueue.length = 0;
    for (const job of this.jobs.values()) {
      if (
        this.committing.has(job.id) ||
        job.status === "completed" ||
        job.status === "failed" ||
        job.status === "cancelled" ||
        job.status === "interrupted"
      ) {
        continue;
      }
      // Chrome owns already-started direct URL downloads. Detach only their
      // local monitor; view-owned muxing and Blob saves must be cancelled.
      if (
        job.protocol === "progressive" &&
        job.browserDownloadId !== undefined
      ) {
        this.controllers.get(job.id)?.abort();
      } else {
        this.cancel(job.id);
      }
    }
    this.controllers.clear();
  }

  private pump(): void {
    while (
      !this.disposed &&
      this.activeCount < this.maxConcurrent &&
      this.pendingQueue.length > 0
    ) {
      const next = this.pendingQueue.shift();
      if (!next) break;
      const job = this.jobs.get(next.jobId);
      if (!job || job.status === "cancelled") continue;
      this.activeCount++;
      void this.executeJob(
        next.jobId,
        next.asset,
        next.options,
        next.fileHandle,
      ).finally(() => {
        this.activeCount--;
        this.pump();
      });
    }
  }

  private async executeJob(
    jobId: string,
    asset: VideoAsset,
    options: DownloadJobOptions,
    fileHandle?: FileSystemFileHandle,
  ): Promise<void> {
    if (this.blockedAssets.has(asset.id)) {
      this.updateJob(jobId, {
        status: "failed",
        error: createVideoError("PROTECTED_MEDIA", "late_protection_detected"),
      });
      return;
    }
    const targetUrl =
      asset.protocol === "hls" || asset.protocol === "dash"
        ? (asset.manifestUrl ?? asset.sourceUrl ?? "")
        : (asset.sourceUrl ?? "");
    const recheck = assertMediaDownloadAllowed(
      targetUrl,
      asset.protectionStatus,
      asset.pageUrl,
      this.urlPolicy,
    );
    if (!recheck.ok) {
      this.updateJob(jobId, { status: "failed", error: recheck.error });
      return;
    }
    const controller = new AbortController();
    this.controllers.set(jobId, controller);

    try {
      if (asset.protocol === "hls" || asset.protocol === "dash") {
        await this.executeStreamingJob(
          jobId,
          asset,
          options,
          controller.signal,
          fileHandle,
        );
      } else {
        await this.executeProgressiveJob(
          jobId,
          asset,
          options,
          controller.signal,
        );
      }
    } catch (err) {
      if (controller.signal.aborted) {
        this.updateJob(jobId, { status: "cancelled" });
      } else {
        const videoErr = isDownloadError(err)
          ? err
          : createVideoError(
              "NETWORK_ERROR",
              err instanceof Error ? err.message : "download_failed",
              true,
            );
        this.updateJob(jobId, { status: "failed", error: videoErr });
      }
    } finally {
      this.controllers.delete(jobId);
    }
  }

  private async executeProgressiveJob(
    jobId: string,
    asset: VideoAsset,
    options: DownloadJobOptions,
    signal: AbortSignal,
  ): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const variant = options.variantId
      ? asset.variants.find((v) => v.id === options.variantId)
      : asset.variants[0];
    const url = variant?.url ?? asset.sourceUrl ?? "";

    const policy = assertMediaDownloadAllowed(
      url,
      asset.protectionStatus,
      asset.pageUrl,
      this.urlPolicy,
    );
    if (!policy.ok) throw policy.error;

    this.updateJob(jobId, { status: "downloading" });

    if (this.downloadNativeUrlImpl) {
      const downloadId = await this.downloadNativeUrlImpl(
        policy.url.href,
        job.filename,
      );
      signal.throwIfAborted();
      this.updateJob(jobId, {
        browserDownloadId: downloadId,
        status: "completed",
      });
      return;
    }

    if (typeof chrome === "undefined" || !chrome.downloads?.download) {
      throw createVideoError("PERMISSION_DENIED", "downloads_api_unavailable");
    }

    const downloadId = await chrome.downloads.download({
      url: policy.url.href,
      filename: job.filename,
      conflictAction: "uniquify",
    });

    if (signal.aborted) {
      void chrome.downloads.cancel(downloadId).catch(() => {});
      signal.throwIfAborted();
    }
    this.updateJob(jobId, { browserDownloadId: downloadId });

    // Monitor Chrome's native download with onChanged + bounded search() polling
    const tracker = new TransferRateTracker();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      const cleanup = () => {
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        chrome.downloads.onChanged.removeListener(onChanged);
        signal.removeEventListener("abort", onAbort);
      };
      const finish = (err?: VideoDownloadError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => {
        if (this.disposed) {
          finish();
          return;
        }
        void chrome.downloads.cancel(downloadId).catch(() => {});
        finish(createVideoError("DOWNLOAD_INTERRUPTED", "cancelled"));
      };
      const pollProgress = () => {
        if (settled || !chrome.downloads?.search) return;
        void chrome.downloads
          .search({ id: downloadId })
          .then(([item]) => {
            if (settled || !item) return;
            const now = Date.now();
            if (item.bytesReceived > 0 || item.totalBytes > 0) {
              const bytes = Math.max(0, item.bytesReceived || 0);
              const total =
                item.totalBytes > 0 ? item.totalBytes : job.totalBytes;
              tracker.record(bytes, now);
              const rate = tracker.rate();
              const eta = tracker.etaSeconds(bytes, total);
              this.updateJob(jobId, {
                downloadedBytes: bytes,
                ...(total !== undefined ? { totalBytes: total } : {}),
                ...(rate !== undefined ? { transferRate: rate } : {}),
                ...(eta !== undefined ? { estimatedRemainingTime: eta } : {}),
              });
            }
            if (item.state === "complete") {
              this.updateJob(jobId, { status: "completed" });
              finish();
            } else if (item.state === "interrupted") {
              finish(
                createVideoError(
                  "DOWNLOAD_INTERRUPTED",
                  item.error ?? "interrupted",
                  true,
                ),
              );
            }
          })
          .catch(() => {});
      };
      const onChanged = (delta: chrome.downloads.DownloadDelta) => {
        if (delta.id !== downloadId) return;
        if (delta.state?.current === "complete") {
          this.updateJob(jobId, { status: "completed" });
          finish();
        } else if (delta.state?.current === "interrupted") {
          finish(
            createVideoError(
              "DOWNLOAD_INTERRUPTED",
              delta.error?.current ?? "interrupted",
              true,
            ),
          );
        }
      };

      chrome.downloads.onChanged.addListener(onChanged);
      signal.addEventListener("abort", onAbort, { once: true });
      pollTimer = setInterval(pollProgress, 750);
      pollProgress();
    });
  }

  private async executeStreamingJob(
    jobId: string,
    asset: VideoAsset,
    options: DownloadJobOptions,
    signal: AbortSignal,
    fileHandle?: FileSystemFileHandle,
  ): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const sink = await createStreamingMediaSink({
      jobId,
      filename: job.filename,
      fileHandle,
    });

    try {
      const variant = options.variantId
        ? asset.variants.find((v) => v.id === options.variantId)
        : asset.variants[0];
      const audioTrack = options.audioTrackId
        ? asset.audioTracks.find((t) => t.id === options.audioTrackId)
        : undefined;
      if (
        (options.variantId && !variant) ||
        (options.audioTrackId && !audioTrack)
      ) {
        throw createVideoError("SOURCE_EXPIRED", "selected_track_unavailable");
      }

      const { runDashVodPipeline, runHlsVodPipeline } = await import(
        "../processing/stream-pipeline"
      );
      signal.throwIfAborted();
      const runner =
        asset.protocol === "dash" ? runDashVodPipeline : runHlsVodPipeline;

      const result = await runner({
        manifestUrl: asset.manifestUrl ?? asset.sourceUrl ?? "",
        protocol: asset.protocol === "dash" ? "dash" : "hls",
        pageUrl: asset.pageUrl,
        selectedVariant: variant,
        selectedAudioTrack: audioTrack,
        audioOnly: options.audioOnly,
        videoOnly: options.videoOnly,
        sink,
        signal,
        urlPolicy: this.urlPolicy,
        onStage: (stage) => {
          this.updateJob(jobId, { status: stage });
        },
        onProgress: (progress) => {
          this.updateJob(jobId, {
            downloadedBytes: progress.downloadedBytes,
            completedSegments: progress.completedSegments,
            totalSegments: progress.totalSegments,
            transferRate: progress.transferRateBytesPerSec,
            estimatedRemainingTime: progress.estimatedRemainingSeconds,
          });
        },
      });

      signal.throwIfAborted();
      const finalFilename = sanitizeVideoFilename(
        job.filename.replace(/\.[^.]+$/, ""),
        result.extension,
      );

      this.updateJob(jobId, {
        filename: finalFilename,
        status: "saving",
        downloadedBytes: result.bytesWritten,
        totalBytes: result.bytesWritten,
      });

      signal.throwIfAborted();
      if (fileHandle) {
        // close() commits the user-selected file irreversibly.
        this.committing.add(jobId);
        this.updateJob(jobId, { cancellable: false });
      }
      const blob = await sink.commit(result.mimeType);
      try {
        if (blob) {
          signal.throwIfAborted();
          if (this.saveBlobImpl) {
            const dlId = await this.saveBlobImpl(blob, finalFilename);
            if (signal.aborted) {
              if (typeof dlId === "number" && typeof chrome !== "undefined") {
                void chrome.downloads?.cancel(dlId).catch(() => {});
              }
              signal.throwIfAborted();
            }
            if (
              typeof dlId === "number" &&
              dlId > 0 &&
              typeof chrome !== "undefined" &&
              typeof chrome.downloads?.onChanged !== "undefined" &&
              typeof chrome.downloads?.search === "function"
            ) {
              this.updateJob(jobId, {
                browserDownloadId: dlId,
                status: "saving",
                downloadedBytes: result.bytesWritten,
                totalBytes: result.bytesWritten,
              });
              await waitForDownloadCompletion(dlId, signal);
            }
            this.updateJob(jobId, {
              ...(dlId !== undefined ? { browserDownloadId: dlId } : {}),
              status: "completed",
              downloadedBytes: result.bytesWritten,
              totalBytes: result.bytesWritten,
            });
          } else if (
            typeof chrome !== "undefined" &&
            chrome.downloads?.download
          ) {
            const blobUrl = URL.createObjectURL(blob);
            try {
              const dlId = await chrome.downloads.download({
                url: blobUrl,
                filename: finalFilename,
                conflictAction: "uniquify",
              });
              if (signal.aborted) {
                void chrome.downloads.cancel(dlId).catch(() => {});
                signal.throwIfAborted();
              }
              this.updateJob(jobId, {
                browserDownloadId: dlId,
                status: "saving",
                downloadedBytes: result.bytesWritten,
                totalBytes: result.bytesWritten,
              });
              if (
                typeof chrome.downloads.onChanged !== "undefined" &&
                typeof chrome.downloads.search === "function"
              ) {
                await waitForDownloadCompletion(dlId, signal);
              }
              this.updateJob(jobId, {
                browserDownloadId: dlId,
                status: "completed",
                downloadedBytes: result.bytesWritten,
                totalBytes: result.bytesWritten,
              });
            } finally {
              URL.revokeObjectURL(blobUrl);
            }
          }
        } else {
          // Written directly to user-selected FileSystemFileHandle
          this.updateJob(jobId, {
            status: "completed",
            downloadedBytes: result.bytesWritten,
            totalBytes: result.bytesWritten,
          });
        }
      } finally {
        await sink.cleanup?.();
      }
    } catch (err) {
      await sink.abort();
      throw err;
    } finally {
      this.committing.delete(jobId);
    }
  }

  private updateJob(
    jobId: string,
    patch: Partial<Omit<DownloadJob, "id" | "assetId" | "createdAt">> & {
      status?: DownloadJobStatus;
    },
  ): void {
    const existing = this.jobs.get(jobId);
    if (!existing || existing.status === "cancelled") return;
    this.jobs.set(jobId, {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    });
    this.notify();
    if (this.persistToSession) {
      void this.persist();
    }
  }

  private notify(): void {
    const terminal = [...this.jobs.values()]
      .filter(isTerminalJob)
      .reverse()
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const job of terminal.slice(MAX_PERSISTED_JOBS)) {
      this.jobs.delete(job.id);
    }
    const snapshot = this.listJobs();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private async persist(): Promise<void> {
    if (typeof chrome === "undefined" || !chrome.storage?.session) return;
    try {
      const list = this.listJobs();
      await chrome.storage.session.set({ [JOBS_STORAGE_KEY]: list });
    } catch {
      // Ignore storage quota errors for metadata persistence
    }
  }
}
