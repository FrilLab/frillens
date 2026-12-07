import type { LiveRecordingState, VideoAsset } from "../../../types/video";
import {
  IncrementalFmp4AvMuxer,
  IncrementalTsToFmp4Muxer,
} from "../processing/fmp4-muxer";
import { fetchSegmentBytes } from "../processing/segment-fetcher";
import { parseHlsManifest } from "../protocols/hls/hls-parser";
import { fetchBoundedManifestText } from "../protocols/manifest-fetcher";
import {
  assertMediaDownloadAllowed,
  createVideoError,
  DEFAULT_VIDEO_BUDGET,
  type UrlPolicyOptions,
} from "../security/media-policy";
import { detectProtectedMedia } from "../security/protected-media-detector";
import {
  createStreamingMediaSink,
  type StreamingMediaSink,
} from "../storage/streaming-file-writer";

export type LiveRecordingListener = (state: LiveRecordingState) => void;

export interface LiveRecorderOptions {
  maxDurationSeconds?: number | undefined;
  urlPolicy?: UrlPolicyOptions | undefined;
  fileHandle?: FileSystemFileHandle | undefined;
  onStateChange?: LiveRecordingListener | undefined;
}

/**
 * User-initiated live HLS stream recorder with bounded memory, incremental
 * disk-backed output, segment deduplication, discontinuity handling, and
 * graceful stop & finalization.
 */
export class LiveStreamRecorder {
  private state: LiveRecordingState;
  private stopRequested = false;
  private cancelRequested = false;
  private finalizing = false;
  private abortController: AbortController | null = null;
  private sink: StreamingMediaSink | null = null;
  private readonly seenKeys = new Set<string>();
  private readonly asset: VideoAsset;
  private readonly options: LiveRecorderOptions;

  constructor(asset: VideoAsset, options: LiveRecorderOptions = {}) {
    this.asset = asset;
    this.options = options;
    this.state = {
      id: `live-${Date.now().toString(36)}`,
      assetId: asset.id,
      status: "ready",
      recordedDuration: 0,
      downloadedBytes: 0,
      segmentCount: 0,
      droppedSegments: 0,
      transferRate: 0,
    };
  }

  getState(): LiveRecordingState {
    return { ...this.state };
  }

  /**
   * Starts recording from the current live playlist window.
   * Returns the finalized Blob (or null if written directly to a FileSystemFileHandle).
   */
  async start(
    playlistUrl: string,
    selectedVariantUrl?: string,
  ): Promise<Blob | null> {
    // Always authorize and inspect the root playlist first (never bypass master-playlist protection checks).
    const policy = assertMediaDownloadAllowed(
      playlistUrl,
      this.asset.protectionStatus,
      this.asset.pageUrl,
      this.options.urlPolicy,
    );
    if (!policy.ok) {
      this.setState({ status: "failed", error: policy.error });
      throw policy.error;
    }

    this.stopRequested = false;
    this.cancelRequested = false;
    this.finalizing = false;
    this.abortController = new AbortController();
    const maxDuration =
      this.options.maxDurationSeconds ??
      DEFAULT_VIDEO_BUDGET.maxLiveRecordingSeconds;

    // Resolve live HLS master playlist to its authorized child media playlist before opening sink.
    let activePlaylistUrl = policy.url.href;
    let prefetchedMedia: ReturnType<typeof parseHlsManifest> | null = null;
    try {
      const rootText = await fetchBoundedManifestText(activePlaylistUrl, {
        pageUrl: this.asset.pageUrl,
        signal: this.abortController.signal,
        urlPolicy: this.options.urlPolicy,
        cache: "no-store",
      });
      const parsedRoot = parseHlsManifest(rootText, activePlaylistUrl);
      if (parsedRoot.encryption) {
        const assessment = detectProtectedMedia({
          hlsEncryptionMethod: parsedRoot.encryption.method,
        });
        if (assessment.blocked) {
          const err = createVideoError("PROTECTED_MEDIA", assessment.reason);
          this.setState({ status: "failed", error: err });
          throw err;
        }
      }
      if (parsedRoot.kind === "master") {
        let targetVariant = parsedRoot.variants[0];
        if (selectedVariantUrl) {
          const matched = parsedRoot.variants.find(
            (v) => v.url === selectedVariantUrl,
          );
          if (!matched) {
            // Do not silently substitute another variant when the user's selected live variant is missing.
            const err = createVideoError(
              "SOURCE_EXPIRED",
              "selected_live_variant_unavailable",
            );
            this.setState({ status: "failed", error: err });
            throw err;
          }
          targetVariant = matched;
        }
        if (!targetVariant) {
          const err = createVideoError("INVALID_MANIFEST", "no_hls_variants");
          this.setState({ status: "failed", error: err });
          throw err;
        }
        const childPolicy = assertMediaDownloadAllowed(
          targetVariant.url,
          this.asset.protectionStatus,
          this.asset.pageUrl,
          this.options.urlPolicy,
        );
        if (!childPolicy.ok) {
          this.setState({ status: "failed", error: childPolicy.error });
          throw childPolicy.error;
        }
        activePlaylistUrl = childPolicy.url.href;
      } else {
        prefetchedMedia = parsedRoot;
      }
    } catch (err) {
      this.abortController = null;
      if (this.cancelRequested) {
        this.setState({ status: "cancelled" });
        return null;
      }
      throw err;
    }

    this.sink = await createStreamingMediaSink({
      jobId: this.state.id,
      filename: this.asset.filename,
      fileHandle: this.options.fileHandle,
    });

    const tsMuxer = new IncrementalTsToFmp4Muxer();
    const fmp4Muxer = new IncrementalFmp4AvMuxer();
    let fmp4InitWritten = false;
    let lastSequence = -1;
    const startedAt = Date.now();

    this.setState({
      status: "recording",
      startedAt,
      recordedDuration: 0,
      downloadedBytes: 0,
      segmentCount: 0,
      droppedSegments: 0,
      transferRate: 0,
    });

    try {
      while (!this.stopRequested && !this.abortController.signal.aborted) {
        const parsed =
          prefetchedMedia ??
          parseHlsManifest(
            await fetchBoundedManifestText(activePlaylistUrl, {
              pageUrl: this.asset.pageUrl,
              signal: this.abortController.signal,
              urlPolicy: this.options.urlPolicy,
              cache: "no-store",
            }),
            activePlaylistUrl,
          );
        prefetchedMedia = null;
        if (parsed.kind !== "media") {
          throw createVideoError(
            "INVALID_MANIFEST",
            "live_expected_media_playlist",
          );
        }
        if (parsed.encryption) {
          const assessment = detectProtectedMedia({
            hlsEncryptionMethod: parsed.encryption.method,
          });
          if (assessment.blocked) {
            throw createVideoError("PROTECTED_MEDIA", assessment.reason);
          }
        }

        for (const seg of parsed.segments) {
          if (this.stopRequested || this.abortController.signal.aborted) break;
          const segKey = `${seg.sequenceNumber}|${seg.url}`;
          if (this.seenKeys.has(segKey)) continue;

          // Detect sequence gaps without claiming historical recovery
          if (lastSequence >= 0 && seg.sequenceNumber > lastSequence + 1) {
            this.state.droppedSegments += seg.sequenceNumber - lastSequence - 1;
          }
          lastSequence = seg.sequenceNumber;
          this.seenKeys.add(segKey);
          // Bound dedupe set memory for multi-hour recordings
          if (this.seenKeys.size > 4096) {
            const first = this.seenKeys.values().next().value;
            if (first !== undefined) this.seenKeys.delete(first);
          }

          const segBytes = await fetchSegmentBytes(seg.url, seg.byteRange, {
            signal: this.abortController.signal,
            urlPolicy: this.options.urlPolicy,
          });

          if (parsed.segmentFormat === "fmp4") {
            if (!fmp4InitWritten && seg.initSegmentUrl) {
              const initBytes = await fetchSegmentBytes(
                seg.initSegmentUrl,
                seg.initSegmentByteRange,
                {
                  signal: this.abortController.signal,
                  urlPolicy: this.options.urlPolicy,
                },
              );
              await this.sink.write(fmp4Muxer.initSingleTrack(initBytes));
              fmp4InitWritten = true;
            }
            await this.sink.write(
              fmp4Muxer.pushVideoSegment(segBytes, Boolean(seg.discontinuity)),
            );
          } else {
            const outChunks = tsMuxer.pushSegment(
              segBytes,
              Boolean(seg.discontinuity),
            );
            for (const chunk of outChunks) {
              await this.sink.write(chunk);
            }
          }

          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          const downloadedBytes = this.sink.getBytesWritten();
          this.setState({
            recordedDuration: this.state.recordedDuration + seg.duration,
            downloadedBytes,
            segmentCount: this.state.segmentCount + 1,
            transferRate: Math.round(downloadedBytes / elapsedSec),
          });

          if (this.state.recordedDuration >= maxDuration) {
            this.stopRequested = true;
            break;
          }
        }

        if (parsed.hasEndList || this.stopRequested) break;

        const pollMs = Math.max(
          1000,
          Math.min(6000, Math.round((parsed.targetDuration || 2) * 500)),
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollMs);
          this.abortController?.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }

      if (this.finalizing) return null;
      this.finalizing = true;

      if (this.cancelRequested) {
        await this.sink.abort();
        this.setState({ status: "cancelled" });
        return null;
      }

      this.setState({ status: "finalizing" });
      if (this.sink.getBytesWritten() === 0) {
        await this.sink.abort();
        const err = createVideoError(
          "DOWNLOAD_INTERRUPTED",
          "no_live_segments_recorded",
        );
        this.setState({ status: "interrupted", error: err });
        return null;
      }

      const blob = await this.sink.commit("video/mp4");
      this.setState({ status: "completed" });
      return blob;
    } catch (err) {
      // Always abort and release open file writers / orphan OPFS files on failure or cancel.
      await this.sink.abort();
      if (this.cancelRequested) {
        this.setState({ status: "cancelled" });
        return null;
      }
      const videoErr =
        typeof err === "object" && err !== null && "code" in err
          ? (err as LiveRecordingState["error"])
          : createVideoError(
              "DOWNLOAD_INTERRUPTED",
              err instanceof Error ? err.message : "live_interrupted",
              true,
            );
      this.setState({ status: "interrupted", error: videoErr });
      throw videoErr;
    } finally {
      this.abortController = null;
    }
  }

  stop(): void {
    if (this.state.status === "recording" && !this.finalizing) {
      this.stopRequested = true;
      this.setState({ status: "stopping" });
    }
  }

  abort(): void {
    this.cancelRequested = true;
    this.stopRequested = true;
    this.abortController?.abort();
  }

  async cleanup(): Promise<void> {
    await this.sink?.cleanup?.();
  }

  private setState(patch: Partial<LiveRecordingState>): void {
    this.state = { ...this.state, ...patch };
    this.options.onStateChange?.(this.getState());
  }
}
