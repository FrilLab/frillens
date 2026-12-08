import type { VideoAsset, VideoVariant } from "../../../types/video";
import {
  inspectStreamingSegmentBytes,
  validateIsoBmffStructure,
  validateMpegTsStructure,
} from "../inspection/container-validator";
import {
  IncrementalFmp4AvMuxer,
  IncrementalTsToFmp4Muxer,
} from "../processing/fmp4-muxer";
import { fetchSegmentBytes } from "../processing/segment-fetcher";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import { parseHlsManifest } from "../protocols/hls/hls-parser";
import { fetchBoundedManifestText } from "../protocols/manifest-fetcher";
import {
  assertMediaDownloadAllowed,
  type UrlPolicyOptions,
} from "../security/media-policy";

export interface StreamingPreviewHandle {
  dispose: () => void;
}

const MAX_PREVIEW_SEGMENTS_BUFFER = 8;

async function appendBufferSafe(
  sb: SourceBuffer,
  chunk: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || chunk.byteLength === 0) return;
  if (sb.updating) {
    await new Promise<void>((resolve) => {
      sb.addEventListener("updateend", () => resolve(), { once: true });
    });
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const onEnd = () => {
      sb.removeEventListener("error", onErr);
      resolve();
    };
    const onErr = () => {
      sb.removeEventListener("updateend", onEnd);
      reject(new Error("source_buffer_append_error"));
    };
    sb.addEventListener("updateend", onEnd, { once: true });
    sb.addEventListener("error", onErr, { once: true });
    try {
      sb.appendBuffer(chunk as Uint8Array<ArrayBuffer>);
    } catch (err) {
      sb.removeEventListener("updateend", onEnd);
      sb.removeEventListener("error", onErr);
      reject(err);
    }
  });
}

/**
 * Attaches an incremental MSE (MediaSource) streaming preview for an authorized
 * HLS or DASH asset so playback begins after the first segment without downloading
 * the entire video.
 */
export function attachStreamingPreview(
  video: HTMLVideoElement,
  asset: VideoAsset,
  options?: {
    variant?: VideoVariant | undefined;
    urlPolicy?: UrlPolicyOptions | undefined;
    onError?: ((reason: string) => void) | undefined;
  },
): StreamingPreviewHandle {
  const controller = new AbortController();
  const signal = controller.signal;
  let objectUrl: string | null = null;

  const dispose = () => {
    controller.abort();
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };

  if (typeof MediaSource === "undefined") {
    options?.onError?.("mse_unsupported");
    return { dispose };
  }

  const manifestUrl = asset.manifestUrl ?? asset.sourceUrl ?? "";
  const policy = assertMediaDownloadAllowed(
    manifestUrl,
    asset.protectionStatus,
    asset.pageUrl,
    options?.urlPolicy,
  );
  if (!policy.ok) {
    options?.onError?.(policy.error.code);
    return { dispose };
  }

  const mediaSource = new MediaSource();
  objectUrl = URL.createObjectURL(mediaSource);
  video.src = objectUrl;

  mediaSource.addEventListener(
    "sourceopen",
    () => {
      void (async () => {
        try {
          const text = await fetchBoundedManifestText(policy.url.href, {
            pageUrl: asset.pageUrl,
            signal,
            urlPolicy: options?.urlPolicy,
          });

          if (asset.protocol === "hls") {
            let parsed = parseHlsManifest(text, policy.url.href);
            if (
              parsed.encryption ||
              parsed.tagDiagnostics.protectionDependentTags.length > 0
            ) {
              throw new Error("PROTECTED_MEDIA");
            }
            if (parsed.tagDiagnostics.unsupportedFeatures.length > 0) {
              throw new Error("UNSUPPORTED_MANIFEST");
            }
            if (parsed.kind === "master") {
              const targetVariant = options?.variant ?? parsed.variants[0];
              if (!targetVariant) throw new Error("no_hls_variant");
              const variantPolicy = assertMediaDownloadAllowed(
                targetVariant.url,
                asset.protectionStatus,
                asset.pageUrl,
                options?.urlPolicy,
              );
              if (!variantPolicy.ok) throw new Error(variantPolicy.error.code);
              const variantText = await fetchBoundedManifestText(
                variantPolicy.url.href,
                {
                  pageUrl: asset.pageUrl,
                  signal,
                  urlPolicy: options?.urlPolicy,
                },
              );
              parsed = parseHlsManifest(variantText, variantPolicy.url.href);
            }
            if (
              parsed.kind !== "media" ||
              parsed.encryption ||
              parsed.tagDiagnostics.protectionDependentTags.length > 0
            ) {
              throw new Error(
                parsed.encryption ||
                  parsed.tagDiagnostics.protectionDependentTags.length > 0
                  ? "PROTECTED_MEDIA"
                  : "invalid_hls",
              );
            }
            if (parsed.tagDiagnostics.unsupportedFeatures.length > 0) {
              throw new Error("UNSUPPORTED_MANIFEST");
            }

            const mime = 'video/mp4; codecs="avc1.640028, mp4a.40.2"';
            const fallbackMime = 'video/mp4; codecs="avc1.42E01E"';
            const sbMime = MediaSource.isTypeSupported(mime)
              ? mime
              : MediaSource.isTypeSupported(fallbackMime)
                ? fallbackMime
                : "video/mp4";
            const sb = mediaSource.addSourceBuffer(sbMime);

            const segments = parsed.segments.slice(
              0,
              MAX_PREVIEW_SEGMENTS_BUFFER,
            );
            if (parsed.segmentFormat === "fmp4" || parsed.hasInitSegment) {
              const muxer = new IncrementalFmp4AvMuxer();
              const first = segments[0];
              if (!first?.initSegmentUrl) {
                throw new Error("missing_hls_video_init");
              }
              const init = await fetchSegmentBytes(
                first.initSegmentUrl,
                first.initSegmentByteRange,
                { signal, urlPolicy: options?.urlPolicy },
              );
              const initCheck = validateIsoBmffStructure(init, {
                allowPrefixOnly: false,
              });
              if (initCheck.protected) throw new Error("PROTECTED_MEDIA");
              if (!initCheck.valid || !initCheck.isInitSegment) {
                throw new Error("invalid_fmp4_init_segment");
              }
              await appendBufferSafe(sb, muxer.initSingleTrack(init), signal);
              for (const seg of segments) {
                if (signal.aborted) break;
                const data = await fetchSegmentBytes(seg.url, seg.byteRange, {
                  signal,
                  urlPolicy: options?.urlPolicy,
                });
                const segCheck = inspectStreamingSegmentBytes(data);
                if (segCheck.kind === "protected") {
                  throw new Error("PROTECTED_MEDIA");
                }
                if (
                  segCheck.kind !== "fmp4_media" &&
                  segCheck.kind !== "progressive_mp4"
                ) {
                  throw new Error(segCheck.reason ?? "invalid_fmp4_segment");
                }
                await appendBufferSafe(
                  sb,
                  muxer.pushVideoSegment(data, Boolean(seg.discontinuity)),
                  signal,
                );
              }
            } else {
              const tsMuxer = new IncrementalTsToFmp4Muxer();
              let confirmedTs = false;
              for (const seg of segments) {
                if (signal.aborted) break;
                const data = await fetchSegmentBytes(seg.url, seg.byteRange, {
                  signal,
                  urlPolicy: options?.urlPolicy,
                });
                if (!confirmedTs) {
                  const segCheck = inspectStreamingSegmentBytes(data);
                  if (segCheck.kind === "protected") {
                    throw new Error("PROTECTED_MEDIA");
                  }
                  if (segCheck.kind === "fmp4_media") {
                    throw new Error("missing_hls_video_init");
                  }
                  if (segCheck.kind !== "ts") {
                    throw new Error(
                      segCheck.reason ?? "unsupported_segment_container",
                    );
                  }
                  confirmedTs = true;
                } else if (!validateMpegTsStructure(data).valid) {
                  throw new Error("invalid_ts_segment");
                }
                for (const chunk of tsMuxer.pushSegment(
                  data,
                  Boolean(seg.discontinuity),
                )) {
                  await appendBufferSafe(sb, chunk, signal);
                }
              }
            }
          } else if (asset.protocol === "dash") {
            const parsed = parseDashManifest(text, policy.url.href);
            if (parsed.contentProtectionSchemes.length > 0) {
              throw new Error("PROTECTED_MEDIA");
            }
            const variant = options?.variant ?? parsed.variants[0];
            const repSegs = variant?.representationId
              ? parsed.segmentsByRepId[variant.representationId]
              : undefined;
            if (!repSegs?.segments.length) throw new Error("no_dash_segments");

            const codecStr = variant?.videoCodec || "avc1.640028";
            const mime = `video/mp4; codecs="${codecStr}"`;
            const sb = mediaSource.addSourceBuffer(
              MediaSource.isTypeSupported(mime)
                ? mime
                : 'video/mp4; codecs="avc1.42E01E"',
            );
            const muxer = new IncrementalFmp4AvMuxer();
            if (repSegs.initSegmentUrl) {
              const init = await fetchSegmentBytes(
                repSegs.initSegmentUrl,
                repSegs.initSegmentByteRange,
                { signal, urlPolicy: options?.urlPolicy },
              );
              await appendBufferSafe(sb, muxer.initSingleTrack(init), signal);
            }
            for (const seg of repSegs.segments.slice(
              0,
              MAX_PREVIEW_SEGMENTS_BUFFER,
            )) {
              if (signal.aborted) break;
              const data = await fetchSegmentBytes(seg.url, seg.byteRange, {
                signal,
                urlPolicy: options?.urlPolicy,
              });
              await appendBufferSafe(sb, muxer.pushVideoSegment(data), signal);
            }
          }

          if (!signal.aborted && mediaSource.readyState === "open") {
            mediaSource.endOfStream();
          }
        } catch (err) {
          if (!signal.aborted) {
            options?.onError?.(
              err instanceof Error ? err.message : "preview_failed",
            );
          }
        }
      })();
    },
    { once: true },
  );

  return { dispose };
}
