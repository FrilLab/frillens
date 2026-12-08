import type {
  AudioTrack,
  MediaSegmentRef,
  VideoVariant,
} from "../../../types/video";
import {
  areFmp4InitSegmentsCompatible,
  extractFmp4InitTrackProfile,
  type Fmp4InitTrackProfile,
  inspectStreamingSegmentBytes,
  validateFmp4FragmentCompatibility,
  validateIsoBmffStructure,
  validateMpegTsStructure,
} from "../inspection/container-validator";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import {
  type HlsTagDiagnostics,
  parseHlsManifest,
} from "../protocols/hls/hls-parser";
import { fetchBoundedManifestText } from "../protocols/manifest-fetcher";
import {
  assertMediaDownloadAllowed,
  createVideoError,
  type UrlPolicyOptions,
} from "../security/media-policy";
import { detectProtectedMedia } from "../security/protected-media-detector";
import type { StreamingMediaSink } from "../storage/streaming-file-writer";
import {
  createStreamingFmp4Muxer,
  createStreamingTsMuxer,
} from "../workers/video-worker-client";
import { boxBody, parseTopLevelBoxes } from "./mp4-boxes";
import {
  fetchSegmentBytes,
  fetchSegmentsOrdered,
  type SegmentFetchProgress,
} from "./segment-fetcher";

export interface StreamPipelineOptions {
  manifestUrl: string;
  protocol: "hls" | "dash";
  pageUrl?: string | undefined;
  selectedVariant?: VideoVariant | undefined;
  selectedAudioTrack?: AudioTrack | undefined;
  audioOnly?: boolean | undefined;
  videoOnly?: boolean | undefined;
  sink: StreamingMediaSink;
  signal?: AbortSignal | undefined;
  urlPolicy?: UrlPolicyOptions | undefined;
  onStage?:
    | ((stage: "preparing" | "downloading" | "muxing" | "finalizing") => void)
    | undefined;
  onProgress?: ((progress: SegmentFetchProgress) => void) | undefined;
}

export interface StreamPipelineResult {
  bytesWritten: number;
  segmentsProcessed: number;
  mimeType: string;
  extension: string;
  workerOffloaded?: boolean;
}

function assertHlsTagsSupported(tagDiagnostics: HlsTagDiagnostics): void {
  if (tagDiagnostics.protectionDependentTags.length > 0) {
    throw createVideoError(
      "PROTECTED_MEDIA",
      `proprietary_protection_tags:${tagDiagnostics.protectionDependentTags[0]}`,
    );
  }
  if (tagDiagnostics.unsupportedFeatures.length > 0) {
    throw createVideoError(
      "UNSUPPORTED_MANIFEST",
      `unsupported_hls_feature:${tagDiagnostics.unsupportedFeatures[0]}`,
    );
  }
}

function initRefKey(
  url: string | undefined,
  byteRange?: { start: number; end: number } | undefined,
): string {
  if (!url) return "";
  return byteRange ? `${url}|${byteRange.start}:${byteRange.end}` : url;
}

function assertValidFmp4InitSegment(
  bytes: Uint8Array | undefined,
  missingDetail: string,
): Fmp4InitTrackProfile {
  if (!bytes || bytes.byteLength === 0) {
    throw createVideoError("INVALID_MEDIA", missingDetail);
  }
  const iso = validateIsoBmffStructure(bytes, { allowPrefixOnly: false });
  if (iso.protected) {
    throw createVideoError(
      "PROTECTED_MEDIA",
      iso.reason ?? "mp4_protection_box_detected",
    );
  }
  if (!iso.valid || !iso.isInitSegment) {
    throw createVideoError(
      "INVALID_MEDIA",
      iso.reason ?? "invalid_fmp4_init_segment",
    );
  }
  const profile = extractFmp4InitTrackProfile(bytes);
  if (!profile) {
    throw createVideoError("INVALID_MEDIA", "incomplete_init_moov_tracks");
  }
  return profile;
}

function assertValidFmp4MediaSegment(
  bytes: Uint8Array,
  initProfile: Fmp4InitTrackProfile,
): void {
  const checked = validateFmp4FragmentCompatibility(bytes, initProfile);
  if (!checked.compatible) {
    throw createVideoError(
      checked.code ?? "INVALID_MEDIA",
      checked.reason ?? "invalid_fmp4_media_segment",
    );
  }
}

async function assertSegmentInitCompatible(
  seg: MediaSegmentRef,
  active: {
    key: string;
    bytes: Uint8Array;
    verifiedCompatibleKeys: Set<string>;
  },
  options: {
    signal?: AbortSignal | undefined;
    urlPolicy?: UrlPolicyOptions | undefined;
  },
): Promise<void> {
  if (!seg.initSegmentUrl) {
    throw createVideoError(
      "UNSUPPORTED_CONTAINER",
      "missing_hls_init_after_change",
    );
  }
  const nextKey = initRefKey(seg.initSegmentUrl, seg.initSegmentByteRange);
  if (nextKey === active.key || active.verifiedCompatibleKeys.has(nextKey)) {
    return;
  }
  const nextInitBytes = await fetchSegmentBytes(
    seg.initSegmentUrl,
    seg.initSegmentByteRange,
    { signal: options.signal, urlPolicy: options.urlPolicy },
  );
  const compat = areFmp4InitSegmentsCompatible(active.bytes, nextInitBytes);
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
  if (active.verifiedCompatibleKeys.size < 16) {
    active.verifiedCompatibleKeys.add(nextKey);
  }
}

/** The single-track muxer preserves tracks rather than extracting them. */
function assertSingleFmp4Track(
  init: Uint8Array | undefined,
  kind: "soun" | "vide",
): void {
  const moov = init && parseTopLevelBoxes(init).find((b) => b.type === "moov");
  const tracks = moov
    ? parseTopLevelBoxes(boxBody(moov)).filter((b) => b.type === "trak")
    : [];
  const track = tracks[0];
  const mdia =
    track && parseTopLevelBoxes(boxBody(track)).find((b) => b.type === "mdia");
  const handler =
    mdia && parseTopLevelBoxes(boxBody(mdia)).find((b) => b.type === "hdlr");
  const type = handler
    ? String.fromCharCode(...boxBody(handler).subarray(8, 12))
    : "";
  if (tracks.length !== 1 || type !== kind) {
    throw createVideoError(
      "UNSUPPORTED_CONTAINER",
      "fmp4_track_extraction_requires_separate_track",
    );
  }
}

async function fetchManifestText(
  url: string,
  pageUrl: string | undefined,
  signal?: AbortSignal,
  urlPolicy?: UrlPolicyOptions,
): Promise<string> {
  return await fetchBoundedManifestText(url, { pageUrl, signal, urlPolicy });
}

/**
 * Executes an end-to-end streaming HLS VOD download & remux pipeline
 * with O(concurrency) bounded memory.
 */
export async function runHlsVodPipeline(
  options: StreamPipelineOptions,
): Promise<StreamPipelineResult> {
  options.onStage?.("preparing");
  const initialCheck = assertMediaDownloadAllowed(
    options.manifestUrl,
    "none",
    options.pageUrl,
    options.urlPolicy,
  );
  if (!initialCheck.ok) throw initialCheck.error;

  const rootText = await fetchManifestText(
    options.manifestUrl,
    options.pageUrl,
    options.signal,
    options.urlPolicy,
  );
  const parsedRoot = parseHlsManifest(rootText, options.manifestUrl);

  if (parsedRoot.encryption) {
    const assessment = detectProtectedMedia({
      hlsEncryptionMethod: parsedRoot.encryption.method,
    });
    if (assessment.blocked) {
      throw createVideoError("PROTECTED_MEDIA", assessment.reason);
    }
  }
  assertHlsTagsSupported(parsedRoot.tagDiagnostics);

  let mediaPlaylistUrl = options.manifestUrl;
  let audioPlaylistUrl: string | undefined;
  let mediaPlaylist = parsedRoot.kind === "media" ? parsedRoot : undefined;

  if (parsedRoot.kind === "master") {
    const variant = options.selectedVariant
      ? parsedRoot.variants.find((v) => v.url === options.selectedVariant?.url)
      : parsedRoot.variants[0];
    if (!variant) {
      throw createVideoError("INVALID_MANIFEST", "no_hls_variants");
    }
    mediaPlaylistUrl = variant.url;
    if (options.selectedAudioTrack && !options.videoOnly) {
      const selectedAudio = parsedRoot.audioTracks.find(
        (track) =>
          track.id === options.selectedAudioTrack?.id &&
          track.url === options.selectedAudioTrack?.url &&
          track.groupId === variant.audioGroupId,
      );
      if (!selectedAudio) {
        throw createVideoError(
          "SOURCE_EXPIRED",
          "selected_hls_audio_unavailable",
        );
      }
      audioPlaylistUrl = selectedAudio.url;
    }
    if (
      !options.selectedAudioTrack &&
      variant.audioGroupId &&
      !options.videoOnly
    ) {
      const groupTrack =
        parsedRoot.audioTracks.find(
          (t) => t.groupId === variant.audioGroupId && t.isDefault,
        ) ??
        parsedRoot.audioTracks.find((t) => t.groupId === variant.audioGroupId);
      if (!groupTrack) {
        throw createVideoError("INVALID_MANIFEST", "missing_hls_audio_group");
      }
      audioPlaylistUrl = groupTrack.url;
    }
    const variantText = await fetchManifestText(
      mediaPlaylistUrl,
      options.pageUrl,
      options.signal,
      options.urlPolicy,
    );
    const parsedVariant = parseHlsManifest(variantText, mediaPlaylistUrl);
    if (parsedVariant.kind !== "media") {
      throw createVideoError("INVALID_MANIFEST", "expected_hls_media_playlist");
    }
    mediaPlaylist = parsedVariant;
  }

  if (
    parsedRoot.kind === "media" &&
    options.selectedAudioTrack &&
    !options.videoOnly
  ) {
    throw createVideoError("SOURCE_EXPIRED", "selected_hls_audio_unavailable");
  }
  if (!mediaPlaylist || mediaPlaylist.segments.length === 0) {
    throw createVideoError("INVALID_MANIFEST", "empty_hls_playlist");
  }

  if (mediaPlaylist.encryption) {
    const assessment = detectProtectedMedia({
      hlsEncryptionMethod: mediaPlaylist.encryption.method,
    });
    if (assessment.blocked) {
      throw createVideoError("PROTECTED_MEDIA", assessment.reason);
    }
  }
  assertHlsTagsSupported(mediaPlaylist.tagDiagnostics);

  // Optional separate audio rendition playlist
  let audioSegments: MediaSegmentRef[] | undefined;
  let audioInitSegment: Uint8Array | undefined;
  if (audioPlaylistUrl && !options.videoOnly) {
    const audioText = await fetchManifestText(
      audioPlaylistUrl,
      options.pageUrl,
      options.signal,
      options.urlPolicy,
    );
    const parsedAudio = parseHlsManifest(audioText, audioPlaylistUrl);
    if (parsedAudio.kind !== "media" || parsedAudio.segments.length === 0) {
      throw createVideoError("INVALID_MANIFEST", "missing_hls_audio_segments");
    }
    if (parsedAudio.encryption) {
      throw createVideoError("PROTECTED_MEDIA", "encrypted_hls_audio");
    }
    assertHlsTagsSupported(parsedAudio.tagDiagnostics);
    audioSegments = parsedAudio.segments;
    const firstAudio = audioSegments[0];
    if (firstAudio?.initSegmentUrl) {
      audioInitSegment = await fetchSegmentBytes(
        firstAudio.initSegmentUrl,
        firstAudio.initSegmentByteRange,
        { signal: options.signal, urlPolicy: options.urlPolicy },
      );
    }
  }

  options.onStage?.("downloading");

  if (mediaPlaylist.segmentFormat === "fmp4" || mediaPlaylist.hasInitSegment) {
    const firstSeg = mediaPlaylist.segments[0];
    const videoInitBytes = firstSeg?.initSegmentUrl
      ? await fetchSegmentBytes(
          firstSeg.initSegmentUrl,
          firstSeg.initSegmentByteRange,
          { signal: options.signal, urlPolicy: options.urlPolicy },
        )
      : undefined;

    if (!videoInitBytes && !(options.audioOnly && audioInitSegment)) {
      throw createVideoError("INVALID_MEDIA", "missing_hls_video_init");
    }
    const videoInitProfile = videoInitBytes
      ? assertValidFmp4InitSegment(videoInitBytes, "missing_hls_video_init")
      : undefined;
    const audioInitProfile = audioSegments
      ? assertValidFmp4InitSegment(audioInitSegment, "missing_hls_audio_init")
      : undefined;
    if (audioSegments && audioInitSegment) {
      assertSingleFmp4Track(audioInitSegment, "soun");
      if (!options.audioOnly) assertSingleFmp4Track(videoInitBytes, "vide");
    }
    if (options.audioOnly) {
      assertSingleFmp4Track(
        audioSegments ? audioInitSegment : videoInitBytes,
        "soun",
      );
    } else if (options.videoOnly) {
      assertSingleFmp4Track(videoInitBytes, "vide");
    }

    const activeVideoInit = videoInitBytes
      ? {
          key: initRefKey(
            firstSeg?.initSegmentUrl,
            firstSeg?.initSegmentByteRange,
          ),
          bytes: videoInitBytes,
          verifiedCompatibleKeys: new Set<string>(),
        }
      : undefined;
    const firstAudioSeg = audioSegments?.[0];
    const activeAudioInit = audioInitSegment
      ? {
          key: initRefKey(
            firstAudioSeg?.initSegmentUrl,
            firstAudioSeg?.initSegmentByteRange,
          ),
          bytes: audioInitSegment,
          verifiedCompatibleKeys: new Set<string>(),
        }
      : undefined;

    const muxer = await createStreamingFmp4Muxer(options.signal);
    try {
      if (
        options.audioOnly &&
        audioInitSegment &&
        audioInitProfile &&
        activeAudioInit &&
        audioSegments
      ) {
        await options.sink.write(
          await muxer.initSingleTrack(audioInitSegment, options.signal),
        );
        const res = await fetchSegmentsOrdered(
          audioSegments,
          async (seg, bytes) => {
            if (seg.isEncrypted) {
              throw createVideoError(
                "PROTECTED_MEDIA",
                "encrypted_hls_segment",
              );
            }
            await assertSegmentInitCompatible(seg, activeAudioInit, options);
            assertValidFmp4MediaSegment(bytes, audioInitProfile);
            await options.sink.write(
              await muxer.pushVideoSegment(
                bytes,
                Boolean(seg.discontinuity),
                options.signal,
              ),
            );
          },
          {
            signal: options.signal,
            urlPolicy: options.urlPolicy,
            onProgress: options.onProgress,
          },
        );
        options.onStage?.("finalizing");
        return {
          bytesWritten: options.sink.getBytesWritten(),
          segmentsProcessed: res.completedSegments,
          mimeType: "audio/mp4",
          extension: "m4a",
          workerOffloaded: muxer.runsInWorker,
        };
      }

      if (
        videoInitBytes &&
        videoInitProfile &&
        activeVideoInit &&
        audioInitSegment &&
        audioInitProfile &&
        activeAudioInit &&
        audioSegments &&
        !options.videoOnly
      ) {
        await options.sink.write(
          await muxer.initDualTrack(
            videoInitBytes,
            audioInitSegment,
            options.signal,
          ),
        );
        const vRes = await fetchSegmentsOrdered(
          mediaPlaylist.segments,
          async (seg, bytes) => {
            if (seg.isEncrypted) {
              throw createVideoError(
                "PROTECTED_MEDIA",
                "encrypted_hls_segment",
              );
            }
            await assertSegmentInitCompatible(seg, activeVideoInit, options);
            assertValidFmp4MediaSegment(bytes, videoInitProfile);
            await options.sink.write(
              await muxer.pushVideoSegment(
                bytes,
                Boolean(seg.discontinuity),
                options.signal,
              ),
            );
          },
          {
            signal: options.signal,
            urlPolicy: options.urlPolicy,
            onProgress: options.onProgress,
          },
        );
        options.onStage?.("muxing");
        const aRes = await fetchSegmentsOrdered(
          audioSegments,
          async (seg, bytes) => {
            if (seg.isEncrypted) {
              throw createVideoError(
                "PROTECTED_MEDIA",
                "encrypted_hls_segment",
              );
            }
            await assertSegmentInitCompatible(seg, activeAudioInit, options);
            assertValidFmp4MediaSegment(bytes, audioInitProfile);
            await options.sink.write(
              await muxer.pushAudioSegment(
                bytes,
                Boolean(seg.discontinuity),
                options.signal,
              ),
            );
          },
          {
            signal: options.signal,
            urlPolicy: options.urlPolicy,
          },
        );
        options.onStage?.("finalizing");
        return {
          bytesWritten: options.sink.getBytesWritten(),
          segmentsProcessed: vRes.completedSegments + aRes.completedSegments,
          mimeType: "video/mp4",
          extension: "mp4",
          workerOffloaded: muxer.runsInWorker,
        };
      }

      if (!videoInitBytes || !videoInitProfile || !activeVideoInit) {
        throw createVideoError("INVALID_MEDIA", "missing_hls_video_init");
      }
      await options.sink.write(
        await muxer.initSingleTrack(videoInitBytes, options.signal),
      );
      const res = await fetchSegmentsOrdered(
        mediaPlaylist.segments,
        async (seg, bytes) => {
          if (seg.isEncrypted) {
            throw createVideoError("PROTECTED_MEDIA", "encrypted_hls_segment");
          }
          await assertSegmentInitCompatible(seg, activeVideoInit, options);
          assertValidFmp4MediaSegment(bytes, videoInitProfile);
          await options.sink.write(
            await muxer.pushVideoSegment(
              bytes,
              Boolean(seg.discontinuity),
              options.signal,
            ),
          );
        },
        {
          signal: options.signal,
          urlPolicy: options.urlPolicy,
          onProgress: options.onProgress,
        },
      );
      options.onStage?.("finalizing");
      return {
        bytesWritten: options.sink.getBytesWritten(),
        segmentsProcessed: res.completedSegments,
        mimeType: options.audioOnly ? "audio/mp4" : "video/mp4",
        extension: options.audioOnly ? "m4a" : "mp4",
        workerOffloaded: muxer.runsInWorker,
      };
    } finally {
      muxer.dispose();
    }
  }

  if (audioSegments) {
    throw createVideoError(
      "UNSUPPORTED_CONTAINER",
      "separate_ts_audio_rendition_unsupported",
    );
  }

  // Advisory segmentFormat is "ts" or "unknown": validate actual segment bytes
  // on the first fetched segment (zero duplicate network reads) before selecting
  // the MPEG-TS transmuxer. Reject fMP4 fragments missing EXT-X-MAP, images,
  // HTML/JSON, protected boxes, and unsupported/malformed containers.
  let confirmedFormat: "ts" | null = null;
  let tsMuxer: Awaited<ReturnType<typeof createStreamingTsMuxer>> | undefined;
  let res: { completedSegments: number };
  try {
    res = await fetchSegmentsOrdered(
      mediaPlaylist.segments,
      async (seg, bytes) => {
        if (seg.isEncrypted) {
          throw createVideoError("PROTECTED_MEDIA", "encrypted_hls_segment");
        }
        if (seg.initSegmentUrl) {
          throw createVideoError(
            "UNSUPPORTED_CONTAINER",
            "mixed_hls_container_transition",
          );
        }
        if (confirmedFormat === null) {
          const checked = inspectStreamingSegmentBytes(bytes);
          if (checked.kind === "protected") {
            throw createVideoError(
              "PROTECTED_MEDIA",
              checked.reason ?? "mp4_protection_box_detected",
            );
          }
          if (checked.kind === "fmp4_media") {
            throw createVideoError("INVALID_MEDIA", "missing_hls_video_init");
          }
          if (checked.kind === "unsupported") {
            throw createVideoError(
              "UNSUPPORTED_CONTAINER",
              checked.reason ?? "unsupported_segment_container",
            );
          }
          if (checked.kind !== "ts") {
            throw createVideoError(
              "INVALID_MEDIA",
              checked.reason ?? "invalid_hls_segment_container",
            );
          }
          confirmedFormat = "ts";
          tsMuxer = await createStreamingTsMuxer({
            audioOnly: options.audioOnly,
            videoOnly: options.videoOnly,
            signal: options.signal,
          });
        } else {
          const tsCheck = validateMpegTsStructure(bytes);
          if (!tsCheck.valid) {
            const inspected = inspectStreamingSegmentBytes(bytes);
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
                "mixed_hls_container_transition",
              );
            }
            throw createVideoError(
              "INVALID_MEDIA",
              tsCheck.reason ?? "invalid_ts_segment",
            );
          }
        }
        if (!tsMuxer) {
          throw createVideoError("MUXING_FAILED", "ts_muxer_not_initialized");
        }
        const outChunks = await tsMuxer.pushSegment(
          bytes,
          Boolean(seg.discontinuity),
          options.signal,
        );
        for (const chunk of outChunks) {
          await options.sink.write(chunk);
        }
      },
      {
        signal: options.signal,
        urlPolicy: options.urlPolicy,
        onProgress: options.onProgress,
      },
    );
  } finally {
    tsMuxer?.dispose();
  }
  options.onStage?.("finalizing");

  if (options.sink.getBytesWritten() === 0) {
    throw createVideoError("MUXING_FAILED", "no_output_bytes_produced");
  }

  return {
    bytesWritten: options.sink.getBytesWritten(),
    segmentsProcessed: res.completedSegments,
    mimeType: options.audioOnly ? "audio/mp4" : "video/mp4",
    extension: options.audioOnly ? "m4a" : "mp4",
    workerOffloaded: tsMuxer?.runsInWorker ?? false,
  };
}

/**
 * Executes an end-to-end streaming DASH VOD download & A/V muxing pipeline
 * with O(concurrency) bounded memory.
 */
export async function runDashVodPipeline(
  options: StreamPipelineOptions,
): Promise<StreamPipelineResult> {
  options.onStage?.("preparing");
  const initialCheck = assertMediaDownloadAllowed(
    options.manifestUrl,
    "none",
    options.pageUrl,
    options.urlPolicy,
  );
  if (!initialCheck.ok) throw initialCheck.error;

  const mpdText = await fetchManifestText(
    options.manifestUrl,
    options.pageUrl,
    options.signal,
    options.urlPolicy,
  );
  const parsed = parseDashManifest(mpdText, options.manifestUrl);

  if (parsed.contentProtectionSchemes.length > 0) {
    const assessment = detectProtectedMedia({
      dashContentProtectionSchemes: parsed.contentProtectionSchemes,
    });
    if (assessment.blocked) {
      throw createVideoError("PROTECTED_MEDIA", assessment.reason);
    }
  }

  const videoVariant = options.audioOnly
    ? undefined
    : options.selectedVariant
      ? parsed.variants.find(
          (v) =>
            v.representationId === options.selectedVariant?.representationId,
        )
      : parsed.variants[0];
  const audioTrack = options.videoOnly
    ? undefined
    : options.selectedAudioTrack
      ? parsed.audioTracks.find(
          (t) =>
            t.representationId === options.selectedAudioTrack?.representationId,
        )
      : parsed.audioTracks[0];
  if (
    (!options.audioOnly && options.selectedVariant && !videoVariant) ||
    (!options.videoOnly && options.selectedAudioTrack && !audioTrack)
  ) {
    throw createVideoError("SOURCE_EXPIRED", "selected_dash_track_unavailable");
  }

  const videoSegs = videoVariant?.representationId
    ? parsed.segmentsByRepId[videoVariant.representationId]
    : undefined;
  const audioSegs = audioTrack?.representationId
    ? parsed.segmentsByRepId[audioTrack.representationId]
    : undefined;

  if (
    (videoVariant &&
      (!videoSegs?.segments.length || !videoSegs.initSegmentUrl)) ||
    (audioTrack &&
      (!audioSegs?.segments.length || !audioSegs.initSegmentUrl)) ||
    (!videoVariant && !audioTrack)
  ) {
    throw createVideoError(
      "UNSUPPORTED_CONTAINER",
      videoSegs?.unsupportedReason ??
        audioSegs?.unsupportedReason ??
        "no_dash_segments",
    );
  }

  options.onStage?.("downloading");
  const muxer = await createStreamingFmp4Muxer(options.signal);
  try {
    const videoInit = videoSegs?.initSegmentUrl
      ? await fetchSegmentBytes(
          videoSegs.initSegmentUrl,
          videoSegs.initSegmentByteRange,
          { signal: options.signal, urlPolicy: options.urlPolicy },
        )
      : undefined;
    const audioInit = audioSegs?.initSegmentUrl
      ? await fetchSegmentBytes(
          audioSegs.initSegmentUrl,
          audioSegs.initSegmentByteRange,
          { signal: options.signal, urlPolicy: options.urlPolicy },
        )
      : undefined;

    let audioInitProfile: Fmp4InitTrackProfile | undefined;
    let videoInitProfile: Fmp4InitTrackProfile | undefined;
    if (audioTrack || options.audioOnly) {
      audioInitProfile = assertValidFmp4InitSegment(
        audioInit,
        "missing_dash_audio_init",
      );
      assertSingleFmp4Track(audioInit, "soun");
    }
    if (videoVariant || options.videoOnly) {
      videoInitProfile = assertValidFmp4InitSegment(
        videoInit,
        "missing_dash_video_init",
      );
      assertSingleFmp4Track(videoInit, "vide");
    }

    let segmentsProcessed = 0;

    if (
      videoInit &&
      videoInitProfile &&
      audioInit &&
      audioInitProfile &&
      videoSegs &&
      audioSegs
    ) {
      // Dual-track A/V muxing
      await options.sink.write(
        await muxer.initDualTrack(videoInit, audioInit, options.signal),
      );

      const totalSegs = videoSegs.segments.length + audioSegs.segments.length;
      let totalBytes = 0;
      let completed = 0;
      const startedAt = Date.now();
      const reportProgress = (segBytes: number) => {
        totalBytes += segBytes;
        completed++;
        const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
        options.onProgress?.({
          completedSegments: completed,
          totalSegments: totalSegs,
          downloadedBytes: totalBytes,
          transferRateBytesPerSec: Math.round(totalBytes / elapsed),
          estimatedRemainingSeconds: Math.round(
            ((totalSegs - completed) * elapsed) / completed,
          ),
        });
      };

      const vRes = await fetchSegmentsOrdered(
        videoSegs.segments,
        async (_seg, bytes) => {
          assertValidFmp4MediaSegment(bytes, videoInitProfile);
          const byteLength = bytes.byteLength;
          await options.sink.write(
            await muxer.pushVideoSegment(bytes, false, options.signal),
          );
          reportProgress(byteLength);
        },
        { signal: options.signal, urlPolicy: options.urlPolicy },
      );

      options.onStage?.("muxing");
      const aRes = await fetchSegmentsOrdered(
        audioSegs.segments,
        async (_seg, bytes) => {
          assertValidFmp4MediaSegment(bytes, audioInitProfile);
          const byteLength = bytes.byteLength;
          await options.sink.write(
            await muxer.pushAudioSegment(bytes, false, options.signal),
          );
          reportProgress(byteLength);
        },
        { signal: options.signal, urlPolicy: options.urlPolicy },
      );
      segmentsProcessed = vRes.completedSegments + aRes.completedSegments;
    } else if (videoSegs?.segments.length) {
      if (!videoInit || !videoInitProfile) {
        throw createVideoError("INVALID_MEDIA", "missing_dash_video_init");
      }
      await options.sink.write(
        await muxer.initSingleTrack(videoInit, options.signal),
      );
      const res = await fetchSegmentsOrdered(
        videoSegs.segments,
        async (_seg, bytes) => {
          assertValidFmp4MediaSegment(bytes, videoInitProfile);
          await options.sink.write(
            await muxer.pushVideoSegment(bytes, false, options.signal),
          );
        },
        {
          signal: options.signal,
          urlPolicy: options.urlPolicy,
          onProgress: options.onProgress,
        },
      );
      segmentsProcessed = res.completedSegments;
    } else if (audioSegs?.segments.length) {
      if (!audioInit || !audioInitProfile) {
        throw createVideoError("INVALID_MEDIA", "missing_dash_audio_init");
      }
      await options.sink.write(
        await muxer.initSingleTrack(audioInit, options.signal),
      );
      const res = await fetchSegmentsOrdered(
        audioSegs.segments,
        async (_seg, bytes) => {
          assertValidFmp4MediaSegment(bytes, audioInitProfile);
          await options.sink.write(
            await muxer.pushVideoSegment(bytes, false, options.signal),
          );
        },
        {
          signal: options.signal,
          urlPolicy: options.urlPolicy,
          onProgress: options.onProgress,
        },
      );
      segmentsProcessed = res.completedSegments;
    }

    options.onStage?.("finalizing");
    if (options.sink.getBytesWritten() === 0) {
      throw createVideoError("MUXING_FAILED", "no_dash_output_bytes");
    }

    return {
      bytesWritten: options.sink.getBytesWritten(),
      segmentsProcessed,
      mimeType: options.audioOnly ? "audio/mp4" : "video/mp4",
      extension: options.audioOnly ? "m4a" : "mp4",
      workerOffloaded: muxer.runsInWorker,
    };
  } finally {
    muxer.dispose();
  }
}
