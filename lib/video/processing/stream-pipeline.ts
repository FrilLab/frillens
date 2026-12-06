import type {
  AudioTrack,
  MediaSegmentRef,
  VideoVariant,
} from "../../../types/video";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import { parseHlsManifest } from "../protocols/hls/hls-parser";
import {
  assertMediaDownloadAllowed,
  createVideoError,
  type UrlPolicyOptions,
} from "../security/media-policy";
import { detectProtectedMedia } from "../security/protected-media-detector";
import type { StreamingMediaSink } from "../storage/streaming-file-writer";
import { IncrementalFmp4AvMuxer, IncrementalTsToFmp4Muxer } from "./fmp4-muxer";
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
}

async function fetchManifestText(
  url: string,
  signal?: AbortSignal,
  urlPolicy?: UrlPolicyOptions,
): Promise<string> {
  const checked = assertMediaDownloadAllowed(url, "none", undefined, urlPolicy);
  if (!checked.ok) throw checked.error;
  const response = await fetch(checked.url.href, {
    method: "GET",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: signal ?? null,
  });
  if (!response.ok) {
    throw createVideoError(
      response.status === 401 || response.status === 403
        ? "PERMISSION_DENIED"
        : response.status === 410
          ? "SOURCE_EXPIRED"
          : "NETWORK_ERROR",
      `manifest_http_${response.status}`,
      response.status >= 500,
    );
  }
  return await response.text();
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

  let mediaPlaylistUrl = options.manifestUrl;
  let audioPlaylistUrl = options.selectedAudioTrack?.url;
  let mediaPlaylist = parsedRoot.kind === "media" ? parsedRoot : undefined;

  if (parsedRoot.kind === "master") {
    const variant = options.selectedVariant ?? parsedRoot.variants[0];
    if (!variant) {
      throw createVideoError("INVALID_MANIFEST", "no_hls_variants");
    }
    mediaPlaylistUrl = variant.url;
    if (!audioPlaylistUrl && variant.audioGroupId && !options.videoOnly) {
      const groupTrack =
        parsedRoot.audioTracks.find(
          (t) => t.groupId === variant.audioGroupId && t.isDefault,
        ) ??
        parsedRoot.audioTracks.find((t) => t.groupId === variant.audioGroupId);
      audioPlaylistUrl = groupTrack?.url;
    }
    const variantText = await fetchManifestText(
      mediaPlaylistUrl,
      options.signal,
      options.urlPolicy,
    );
    const parsedVariant = parseHlsManifest(variantText, mediaPlaylistUrl);
    if (parsedVariant.kind !== "media") {
      throw createVideoError("INVALID_MANIFEST", "expected_hls_media_playlist");
    }
    mediaPlaylist = parsedVariant;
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

  // Optional separate audio rendition playlist
  let audioSegments: MediaSegmentRef[] | undefined;
  let audioInitSegment: Uint8Array | undefined;
  if (audioPlaylistUrl && !options.videoOnly) {
    const audioText = await fetchManifestText(
      audioPlaylistUrl,
      options.signal,
      options.urlPolicy,
    );
    const parsedAudio = parseHlsManifest(audioText, audioPlaylistUrl);
    if (parsedAudio.kind === "media" && parsedAudio.segments.length > 0) {
      if (parsedAudio.encryption) {
        throw createVideoError("PROTECTED_MEDIA", "encrypted_hls_audio");
      }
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
  }

  options.onStage?.("downloading");

  if (mediaPlaylist.segmentFormat === "fmp4") {
    const firstSeg = mediaPlaylist.segments[0];
    const videoInitBytes = firstSeg?.initSegmentUrl
      ? await fetchSegmentBytes(
          firstSeg.initSegmentUrl,
          firstSeg.initSegmentByteRange,
          { signal: options.signal, urlPolicy: options.urlPolicy },
        )
      : undefined;

    const muxer = new IncrementalFmp4AvMuxer();
    if (options.audioOnly && audioInitSegment && audioSegments) {
      await options.sink.write(muxer.initSingleTrack(audioInitSegment));
      const res = await fetchSegmentsOrdered(
        audioSegments,
        async (seg, bytes) => {
          await options.sink.write(
            muxer.pushVideoSegment(bytes, Boolean(seg.discontinuity)),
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
      };
    }

    if (
      videoInitBytes &&
      audioInitSegment &&
      audioSegments &&
      !options.videoOnly
    ) {
      await options.sink.write(
        muxer.initDualTrack(videoInitBytes, audioInitSegment),
      );
      const vRes = await fetchSegmentsOrdered(
        mediaPlaylist.segments,
        async (seg, bytes) => {
          await options.sink.write(
            muxer.pushVideoSegment(bytes, Boolean(seg.discontinuity)),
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
          await options.sink.write(
            muxer.pushAudioSegment(bytes, Boolean(seg.discontinuity)),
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
      };
    }

    if (videoInitBytes) {
      await options.sink.write(muxer.initSingleTrack(videoInitBytes));
    }
    const res = await fetchSegmentsOrdered(
      mediaPlaylist.segments,
      async (seg, bytes) => {
        await options.sink.write(
          muxer.pushVideoSegment(bytes, Boolean(seg.discontinuity)),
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
    };
  }

  // MPEG-TS HLS -> Incremental transmux to playable MP4
  const tsMuxer = new IncrementalTsToFmp4Muxer({
    audioOnly: options.audioOnly,
    videoOnly: options.videoOnly,
  });
  const res = await fetchSegmentsOrdered(
    mediaPlaylist.segments,
    async (seg, bytes) => {
      if (seg.isEncrypted) {
        throw createVideoError("PROTECTED_MEDIA", "encrypted_hls_segment");
      }
      const outChunks = tsMuxer.pushSegment(bytes, Boolean(seg.discontinuity));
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
  options.onStage?.("finalizing");

  if (options.sink.getBytesWritten() === 0) {
    throw createVideoError("MUXING_FAILED", "no_output_bytes_produced");
  }

  return {
    bytesWritten: options.sink.getBytesWritten(),
    segmentsProcessed: res.completedSegments,
    mimeType: options.audioOnly ? "audio/mp4" : "video/mp4",
    extension: options.audioOnly ? "m4a" : "mp4",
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
    : (options.selectedVariant ?? parsed.variants[0]);
  const audioTrack = options.videoOnly
    ? undefined
    : (options.selectedAudioTrack ?? parsed.audioTracks[0]);

  const videoSegs = videoVariant?.representationId
    ? parsed.segmentsByRepId[videoVariant.representationId]
    : undefined;
  const audioSegs = audioTrack?.representationId
    ? parsed.segmentsByRepId[audioTrack.representationId]
    : undefined;

  if (!videoSegs?.segments.length && !audioSegs?.segments.length) {
    throw createVideoError(
      "UNSUPPORTED_CONTAINER",
      videoSegs?.unsupportedReason ??
        audioSegs?.unsupportedReason ??
        "no_dash_segments",
    );
  }

  options.onStage?.("downloading");
  const muxer = new IncrementalFmp4AvMuxer();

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

  let segmentsProcessed = 0;

  if (videoInit && audioInit && videoSegs && audioSegs) {
    // Dual-track A/V muxing
    await options.sink.write(muxer.initDualTrack(videoInit, audioInit));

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
        await options.sink.write(muxer.pushVideoSegment(bytes));
        reportProgress(bytes.byteLength);
      },
      { signal: options.signal, urlPolicy: options.urlPolicy },
    );

    options.onStage?.("muxing");
    const aRes = await fetchSegmentsOrdered(
      audioSegs.segments,
      async (_seg, bytes) => {
        await options.sink.write(muxer.pushAudioSegment(bytes));
        reportProgress(bytes.byteLength);
      },
      { signal: options.signal, urlPolicy: options.urlPolicy },
    );
    segmentsProcessed = vRes.completedSegments + aRes.completedSegments;
  } else if (videoSegs?.segments.length) {
    if (videoInit) {
      await options.sink.write(muxer.initSingleTrack(videoInit));
    }
    const res = await fetchSegmentsOrdered(
      videoSegs.segments,
      async (_seg, bytes) => {
        await options.sink.write(
          videoInit ? muxer.pushVideoSegment(bytes) : bytes,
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
    if (audioInit) {
      await options.sink.write(muxer.initSingleTrack(audioInit));
    }
    const res = await fetchSegmentsOrdered(
      audioSegs.segments,
      async (_seg, bytes) => {
        await options.sink.write(
          audioInit ? muxer.pushVideoSegment(bytes) : bytes,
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
  };
}
