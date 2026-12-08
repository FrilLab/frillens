import type { LiveRecordingState, VideoAsset } from "../../../types/video";
import {
  areFmp4InitSegmentsCompatible,
  extractFmp4InitTrackProfile,
  type Fmp4InitTrackProfile,
  inspectStreamingSegmentBytes,
  validateFmp4FragmentCompatibility,
  validateIsoBmffStructure,
  validateMpegTsStructure,
} from "../inspection/container-validator";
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
import {
  createStreamingFmp4Muxer,
  createStreamingTsMuxer,
  type StreamingFmp4MuxerSession,
  type StreamingTsMuxerSession,
} from "../workers/video-worker-client";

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
  private committing = false;
  private abortController: AbortController | null = null;
  private sink: StreamingMediaSink | null = null;
  private readonly seenKeys = new Set<string>();
  private readonly asset: VideoAsset;
  private readonly options: LiveRecorderOptions;

  constructor(asset: VideoAsset, options: LiveRecorderOptions = {}) {
    this.asset = asset;
    this.options = options;
    this.state = {
      id: `live-${crypto.randomUUID()}`,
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
    this.committing = false;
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
      if (parsedRoot.tagDiagnostics.protectionDependentTags.length > 0) {
        const err = createVideoError(
          "PROTECTED_MEDIA",
          `proprietary_protection_tags:${parsedRoot.tagDiagnostics.protectionDependentTags[0]}`,
        );
        this.setState({ status: "failed", error: err });
        throw err;
      }
      if (parsedRoot.tagDiagnostics.unsupportedFeatures.length > 0) {
        const err = createVideoError(
          "UNSUPPORTED_MANIFEST",
          `unsupported_hls_feature:${parsedRoot.tagDiagnostics.unsupportedFeatures[0]}`,
        );
        this.setState({ status: "failed", error: err });
        throw err;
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
        const audioGroupId = targetVariant.audioGroupId;
        if (
          audioGroupId &&
          parsedRoot.audioTracks.some(
            (track) => track.groupId === audioGroupId && track.url,
          )
        ) {
          const err = createVideoError(
            "UNSUPPORTED_CONTAINER",
            "separate_live_audio_rendition_unsupported",
          );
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

    let tsMuxer: StreamingTsMuxerSession | undefined;
    let fmp4Muxer: StreamingFmp4MuxerSession | undefined;
    let confirmedContainer: "fmp4" | "ts" | null = null;
    let activeInitKey: string | null = null;
    let activeInitBytes: Uint8Array | null = null;
    let activeInitProfile: Fmp4InitTrackProfile | null = null;
    const verifiedInitKeys = new Set<string>();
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
        if (parsed.tagDiagnostics.protectionDependentTags.length > 0) {
          throw createVideoError(
            "PROTECTED_MEDIA",
            `proprietary_protection_tags:${parsed.tagDiagnostics.protectionDependentTags[0]}`,
          );
        }
        if (parsed.tagDiagnostics.unsupportedFeatures.length > 0) {
          throw createVideoError(
            "UNSUPPORTED_MANIFEST",
            `unsupported_hls_feature:${parsed.tagDiagnostics.unsupportedFeatures[0]}`,
          );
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

          if (seg.isEncrypted) {
            throw createVideoError("PROTECTED_MEDIA", "encrypted_hls_segment");
          }

          const segRequestsFmp4 =
            parsed.segmentFormat === "fmp4" ||
            parsed.hasInitSegment ||
            Boolean(seg.initSegmentUrl);

          if (confirmedContainer === "ts" && segRequestsFmp4) {
            throw createVideoError(
              "UNSUPPORTED_CONTAINER",
              "mixed_live_container_transition",
            );
          }
          if (confirmedContainer === "fmp4" && !seg.initSegmentUrl) {
            throw createVideoError(
              "UNSUPPORTED_CONTAINER",
              "missing_live_init_after_change",
            );
          }

          if (segRequestsFmp4) {
            fmp4Muxer ??= await createStreamingFmp4Muxer(
              this.abortController.signal,
            );
            if (!seg.initSegmentUrl) {
              throw createVideoError("INVALID_MEDIA", "missing_live_init");
            }
            const segInitKey = seg.initSegmentByteRange
              ? `${seg.initSegmentUrl}|${seg.initSegmentByteRange.start}:${seg.initSegmentByteRange.end}`
              : seg.initSegmentUrl;
            if (!activeInitBytes || !activeInitProfile) {
              const initBytes = await fetchSegmentBytes(
                seg.initSegmentUrl,
                seg.initSegmentByteRange,
                {
                  signal: this.abortController.signal,
                  urlPolicy: this.options.urlPolicy,
                },
              );
              const initCheck = validateIsoBmffStructure(initBytes, {
                allowPrefixOnly: false,
              });
              if (initCheck.protected) {
                throw createVideoError(
                  "PROTECTED_MEDIA",
                  initCheck.reason ?? "mp4_protection_box_detected",
                );
              }
              if (!initCheck.valid || !initCheck.isInitSegment) {
                throw createVideoError(
                  "INVALID_MEDIA",
                  initCheck.reason ?? "invalid_live_init",
                );
              }
              const profile = extractFmp4InitTrackProfile(initBytes);
              if (!profile) {
                throw createVideoError(
                  "INVALID_MEDIA",
                  "incomplete_init_moov_tracks",
                );
              }
              await this.sink.write(
                await fmp4Muxer.initSingleTrack(
                  initBytes,
                  this.abortController.signal,
                ),
              );
              activeInitKey = segInitKey;
              activeInitBytes = initBytes;
              activeInitProfile = profile;
              verifiedInitKeys.add(segInitKey);
              confirmedContainer = "fmp4";
            } else if (
              segInitKey !== activeInitKey &&
              !verifiedInitKeys.has(segInitKey)
            ) {
              const nextInitBytes = await fetchSegmentBytes(
                seg.initSegmentUrl,
                seg.initSegmentByteRange,
                {
                  signal: this.abortController.signal,
                  urlPolicy: this.options.urlPolicy,
                },
              );
              const compat = areFmp4InitSegmentsCompatible(
                activeInitBytes,
                nextInitBytes,
              );
              if (compat.protected) {
                throw createVideoError(
                  "PROTECTED_MEDIA",
                  compat.reason ?? "mp4_protection_box_detected",
                );
              }
              if (!compat.compatible) {
                throw createVideoError(
                  "UNSUPPORTED_CONTAINER",
                  `incompatible_hls_init_change:${compat.reason ?? "mismatch"}`,
                );
              }
              if (verifiedInitKeys.size < 16) {
                verifiedInitKeys.add(segInitKey);
              }
            }
            const fragCheck = validateFmp4FragmentCompatibility(
              segBytes,
              activeInitProfile,
            );
            if (!fragCheck.compatible) {
              throw createVideoError(
                fragCheck.code ?? "INVALID_MEDIA",
                fragCheck.reason ?? "invalid_live_fmp4_segment",
              );
            }
            await this.sink.write(
              await fmp4Muxer.pushVideoSegment(
                segBytes,
                Boolean(seg.discontinuity),
                this.abortController.signal,
              ),
            );
          } else {
            if (!tsMuxer) {
              const segCheck = inspectStreamingSegmentBytes(segBytes);
              if (segCheck.kind === "protected") {
                throw createVideoError(
                  "PROTECTED_MEDIA",
                  segCheck.reason ?? "mp4_protection_box_detected",
                );
              }
              if (segCheck.kind === "fmp4_media") {
                throw createVideoError("INVALID_MEDIA", "missing_live_init");
              }
              if (segCheck.kind === "unsupported") {
                throw createVideoError(
                  "UNSUPPORTED_CONTAINER",
                  segCheck.reason ?? "unsupported_live_segment_container",
                );
              }
              if (segCheck.kind !== "ts") {
                throw createVideoError(
                  "INVALID_MEDIA",
                  segCheck.reason ?? "invalid_live_segment_container",
                );
              }
              tsMuxer = await createStreamingTsMuxer({
                signal: this.abortController.signal,
              });
              confirmedContainer = "ts";
            } else {
              const tsCheck = validateMpegTsStructure(segBytes);
              if (!tsCheck.valid) {
                const inspected = inspectStreamingSegmentBytes(segBytes);
                if (inspected.kind === "protected") {
                  throw createVideoError(
                    "PROTECTED_MEDIA",
                    inspected.reason ?? "mp4_protection_box_detected",
                  );
                }
                if (
                  inspected.kind === "fmp4_media" ||
                  inspected.kind === "fmp4_init" ||
                  inspected.kind === "progressive_mp4" ||
                  inspected.kind === "unsupported"
                ) {
                  throw createVideoError(
                    "UNSUPPORTED_CONTAINER",
                    "mixed_live_container_transition",
                  );
                }
                throw createVideoError(
                  "INVALID_MEDIA",
                  tsCheck.reason ?? "invalid_ts_segment",
                );
              }
            }
            const outChunks = await tsMuxer.pushSegment(
              segBytes,
              Boolean(seg.discontinuity),
              this.abortController.signal,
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
          const signal = this.abortController?.signal;
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, pollMs);
          if (signal?.aborted) finish();
          else signal?.addEventListener("abort", finish, { once: true });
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

      // A subscriber may have cancelled synchronously on the finalizing update.
      this.abortController.signal.throwIfAborted();
      if (this.options.fileHandle) {
        this.committing = true;
        this.setState({ cancellable: false });
      }
      const blob = await this.sink.commit("video/mp4");
      if (this.cancelRequested) {
        await this.sink.cleanup?.();
        this.setState({ status: "cancelled", cancellable: false });
        return null;
      }
      this.setState({ status: "completed", cancellable: false });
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
      tsMuxer?.dispose();
      fmp4Muxer?.dispose();
      this.committing = false;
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
    if (this.committing) return;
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
