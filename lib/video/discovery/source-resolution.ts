import type {
  ResolvedMediaKind,
  VideoContainerFormat,
  VideoProtocol,
} from "../../../types/video";
import {
  isKnownImageBytes,
  isKnownNonMediaTextBytes,
  type MediaBinaryRole,
} from "../inspection/container-validator";
import {
  detectFormatFromBytes,
  detectVideoFormat,
} from "../inspection/format-detector";
import {
  assertMediaDownloadAllowed,
  createVideoError,
  type UrlPolicyOptions,
} from "../security/media-policy";
import {
  detectProtectedMedia,
  hasMp4ProtectionBoxes,
  type ProtectionAssessment,
} from "../security/protected-media-detector";
import {
  detectManifestKind,
  isLikelyMediaSegmentUrl,
} from "./manifest-detector";

export type DiscoveryEvidenceStrength =
  | "validated_body"
  | "mime_and_extension"
  | "mime_only"
  | "extension_only"
  | "dom_element_only"
  | "none";

export interface MediaSourceEvidence {
  url?: string | undefined;
  pageUrl?: string | undefined;
  contentType?: string | undefined;
  contentDisposition?: string | undefined;
  contentRange?: string | undefined;
  category?: "video" | "audio" | undefined;
  mediaStatus?:
    | "protected"
    | "stream_manifest"
    | "stream_or_blob"
    | "unresolved_stream"
    | undefined;
  hasMediaKeys?: boolean | undefined;
  encryptedEventSeen?: boolean | undefined;
  hlsEncryptionMethod?: string | undefined;
  dashContentProtectionSchemes?: string[] | undefined;
  isSrcObject?: boolean | undefined;
  isLiveDuration?: boolean | undefined;
  bodyPrefix?: string | undefined;
  headerBytes?: Uint8Array | undefined;
  totalLength?: number | undefined;
}

export interface MediaSourceResolution {
  kind: ResolvedMediaKind;
  protocol: VideoProtocol;
  container: VideoContainerFormat;
  category: "video" | "audio";
  mimeType?: string | undefined;
  /** True only when confirmed from inspected response bytes/body, never MIME alone. */
  validated: boolean;
  evidenceStrength: DiscoveryEvidenceStrength;
  /** True when advisory MIME and URL extension disagree without byte confirmation. */
  contradictoryMetadata?: boolean | undefined;
  mediaRole?: MediaBinaryRole | undefined;
  isSegment: boolean;
  isInitSegment?: boolean | undefined;
  rejectionReason?: string | undefined;
  protection: ProtectionAssessment;
}

const NON_MEDIA_MIME_EXACT = new Set([
  "application/json",
  "text/html",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "text/css",
]);

function baseMime(contentType: string | undefined): string {
  return (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function isDefinitivelyNonMediaMime(mime: string): boolean {
  if (!mime) return false;
  return (
    NON_MEDIA_MIME_EXACT.has(mime) ||
    mime.startsWith("image/") ||
    mime.startsWith("font/")
  );
}

/**
 * Pure, zero-network source-resolution classifier that distinguishes discovery
 * evidence from validated media across progressive, HLS, DASH, ordinary Blob,
 * MSE-backed, unresolved streaming, and protected media.
 */
export function classifyMediaSourceEvidence(
  evidence: MediaSourceEvidence,
): MediaSourceResolution {
  const protection = detectProtectedMedia({
    url: evidence.url,
    pageUrl: evidence.pageUrl,
    hasMediaKeys: evidence.hasMediaKeys || evidence.mediaStatus === "protected",
    encryptedEventSeen: evidence.encryptedEventSeen,
    hlsEncryptionMethod: evidence.hlsEncryptionMethod,
    dashContentProtectionSchemes: evidence.dashContentProtectionSchemes,
    mp4Boxes: evidence.headerBytes,
  });

  const defaultCategory = evidence.category ?? "video";
  const mime = baseMime(evidence.contentType);

  if (protection.blocked) {
    const manifestKind = detectManifestKind({
      url: evidence.url,
      contentType: evidence.contentType,
      bodyPrefix: evidence.bodyPrefix,
    });
    return {
      kind: "protected",
      protocol:
        manifestKind ??
        (evidence.url?.startsWith("blob:") ? "blob" : "unknown"),
      container: manifestKind ?? "unknown",
      category: defaultCategory,
      ...(mime ? { mimeType: mime } : {}),
      validated: Boolean(evidence.bodyPrefix || evidence.headerBytes),
      evidenceStrength:
        evidence.bodyPrefix || evidence.headerBytes
          ? "validated_body"
          : "dom_element_only",
      isSegment: false,
      protection,
    };
  }

  // Confirmed body/header bytes take precedence over advisory MIME or URL suffix.
  if (evidence.headerBytes && evidence.headerBytes.length >= 4) {
    const fromBytes = detectFormatFromBytes(evidence.headerBytes, {
      allowPrefixOnly: true,
      totalLength: evidence.totalLength,
    });
    if (fromBytes) {
      if (fromBytes.isSegment || fromBytes.isInitSegment) {
        return {
          kind: "unresolved_stream",
          protocol: "unknown",
          container: fromBytes.container,
          category: fromBytes.category,
          mimeType: fromBytes.mimeType,
          validated: true,
          evidenceStrength: "validated_body",
          mediaRole:
            fromBytes.mediaRole ??
            (fromBytes.isInitSegment ? "init_segment" : "media_segment"),
          isSegment: true,
          ...(fromBytes.isInitSegment ? { isInitSegment: true } : {}),
          protection,
        };
      }
      const kind: ResolvedMediaKind =
        fromBytes.protocol === "hls"
          ? "hls_manifest"
          : fromBytes.protocol === "dash"
            ? "dash_manifest"
            : "progressive";
      return {
        kind,
        protocol: fromBytes.protocol,
        container: fromBytes.container,
        category: fromBytes.category,
        mimeType: fromBytes.mimeType,
        validated: true,
        evidenceStrength: "validated_body",
        mediaRole:
          fromBytes.mediaRole ??
          (fromBytes.protocol === "hls" || fromBytes.protocol === "dash"
            ? "manifest"
            : "progressive_media"),
        isSegment: false,
        protection,
      };
    }

    // Actual response bytes were inspected and did not match any supported media
    // or manifest container. Never fall back to trusting contradictory advisory
    // MIME headers or filename extensions.
    const imageBytes = isKnownImageBytes(evidence.headerBytes);
    const nonMediaText =
      !imageBytes && isKnownNonMediaTextBytes(evidence.headerBytes);
    return {
      kind: "unresolved_stream",
      protocol: "unknown",
      container: "unknown",
      category: defaultCategory,
      ...(mime ? { mimeType: mime } : {}),
      validated: false,
      evidenceStrength: "none",
      contradictoryMetadata: Boolean(mime || evidence.url),
      mediaRole: imageBytes ? "image" : "non_media",
      isSegment: false,
      rejectionReason: imageBytes
        ? "image_payload_not_media"
        : nonMediaText
          ? "non_media_text_payload"
          : "invalid_or_unsupported_binary",
      protection,
    };
  }

  if (evidence.bodyPrefix) {
    const bodyKind = detectManifestKind({ bodyPrefix: evidence.bodyPrefix });
    if (bodyKind) {
      return {
        kind: bodyKind === "hls" ? "hls_manifest" : "dash_manifest",
        protocol: bodyKind,
        container: bodyKind,
        category: defaultCategory,
        mimeType:
          bodyKind === "hls"
            ? "application/vnd.apple.mpegurl"
            : "application/dash+xml",
        validated: true,
        evidenceStrength: "validated_body",
        mediaRole: "manifest",
        isSegment: false,
        protection,
      };
    }
  }

  // MSE / srcObject / unresolved stream detection (never treated as downloadable Blob).
  const isBlob = evidence.url?.startsWith("blob:") ?? false;
  if (
    evidence.isSrcObject ||
    evidence.mediaStatus === "unresolved_stream" ||
    (isBlob && evidence.isLiveDuration)
  ) {
    return {
      kind: isBlob || evidence.isSrcObject ? "mse_stream" : "unresolved_stream",
      protocol: "mse",
      container: "unknown",
      category: defaultCategory,
      ...(mime ? { mimeType: mime } : {}),
      validated: false,
      evidenceStrength: "dom_element_only",
      isSegment: false,
      protection,
    };
  }

  if (isBlob) {
    return {
      kind: "ordinary_blob",
      protocol: "blob",
      container: "unknown",
      category: defaultCategory,
      ...(mime ? { mimeType: mime } : {}),
      validated: false,
      evidenceStrength: "dom_element_only",
      isSegment: false,
      protection,
    };
  }

  // Reject definitively non-media MIME types (e.g. JSON APIs, HTML pages, analytics).
  if (isDefinitivelyNonMediaMime(mime)) {
    return {
      kind: "unresolved_stream",
      protocol: "unknown",
      container: "unknown",
      category: defaultCategory,
      mimeType: mime,
      validated: false,
      evidenceStrength: "none",
      mediaRole: mime.startsWith("image/") ? "image" : "non_media",
      isSegment: false,
      protection,
    };
  }

  // Reject individual streaming segments from becoming standalone videos.
  if (
    evidence.url &&
    isLikelyMediaSegmentUrl(
      evidence.url,
      evidence.contentType,
      evidence.contentRange,
    )
  ) {
    return {
      kind: "unresolved_stream",
      protocol: "unknown",
      container: "unknown",
      category: defaultCategory,
      ...(mime ? { mimeType: mime } : {}),
      validated: false,
      evidenceStrength: "none",
      isSegment: true,
      protection,
    };
  }

  // Advisory manifest detection (MIME and/or extension) — never marks validated=true.
  const mimeManifest = detectManifestKind({
    contentType: evidence.contentType,
  });
  const urlManifest = detectManifestKind({ url: evidence.url });
  const manifestKind = mimeManifest ?? urlManifest;
  if (manifestKind) {
    const manifestContradiction = Boolean(
      mimeManifest && urlManifest && mimeManifest !== urlManifest,
    );
    const evidenceStrength: DiscoveryEvidenceStrength =
      mimeManifest && urlManifest && !manifestContradiction
        ? "mime_and_extension"
        : mimeManifest
          ? "mime_only"
          : "extension_only";
    return {
      kind: manifestKind === "hls" ? "hls_manifest" : "dash_manifest",
      protocol: manifestKind,
      container: manifestKind,
      category: defaultCategory,
      mimeType:
        mime ||
        (manifestKind === "hls"
          ? "application/vnd.apple.mpegurl"
          : "application/dash+xml"),
      validated: false,
      evidenceStrength,
      ...(manifestContradiction ? { contradictoryMetadata: true } : {}),
      isSegment: false,
      protection,
    };
  }

  // Advisory progressive detection.
  const mimeDetected = evidence.contentType
    ? detectVideoFormat({ contentType: evidence.contentType })
    : null;
  const urlDetected = detectVideoFormat({
    url: evidence.url,
    contentDisposition: evidence.contentDisposition,
  });

  const hasMimeMatch = Boolean(
    mimeDetected && mimeDetected.container !== "unknown",
  );
  const hasUrlMatch = urlDetected.container !== "unknown";

  if (hasMimeMatch || hasUrlMatch) {
    const containerContradiction = Boolean(
      hasMimeMatch &&
        hasUrlMatch &&
        mimeDetected &&
        mimeDetected.container !== urlDetected.container &&
        !(
          (mimeDetected.container === "mp4" &&
            (urlDetected.container === "m4v" ||
              urlDetected.container === "m4a")) ||
          (mimeDetected.container === "ogg" &&
            urlDetected.container === "opus") ||
          (mimeDetected.container === "webm" &&
            urlDetected.container === "webm_audio")
        ),
    );
    const chosen = hasMimeMatch && mimeDetected ? mimeDetected : urlDetected;
    const evidenceStrength: DiscoveryEvidenceStrength =
      hasMimeMatch && hasUrlMatch && !containerContradiction
        ? "mime_and_extension"
        : hasMimeMatch
          ? "mime_only"
          : "extension_only";
    return {
      kind: "progressive",
      protocol: chosen.protocol,
      container: chosen.container,
      category: evidence.category ?? chosen.category,
      mimeType: chosen.mimeType ?? (mime || undefined),
      validated: false,
      evidenceStrength,
      ...(containerContradiction ? { contradictoryMetadata: true } : {}),
      isSegment: false,
      protection,
    };
  }

  return {
    kind: "unresolved_stream",
    protocol: "unknown",
    container: "unknown",
    category: defaultCategory,
    ...(mime ? { mimeType: mime } : {}),
    validated: false,
    evidenceStrength: evidence.url ? "dom_element_only" : "none",
    isSegment: false,
    protection,
  };
}

const MAX_PREFIX_INSPECT_BYTES = 64 * 1024;

export interface BoundedPrefixResolution {
  resolution: MediaSourceResolution;
  totalLength?: number | undefined;
  contentType?: string | undefined;
}

/**
 * Bounded, user-initiated prefix inspection for an explicitly selected,
 * already-observed authorized candidate with missing or ambiguous format metadata.
 *
 * - Never probes un-observed URLs or guesses endpoints.
 * - Uses Range: bytes=0-65535 and aborts immediately on HTTP 200 after 64 KiB.
 * - Rejects redirects, credentials, protected containers, and non-media bodies.
 */
export async function resolveObservedCandidatePrefix(
  url: string,
  options: {
    pageUrl?: string | undefined;
    signal?: AbortSignal | undefined;
    urlPolicy?: UrlPolicyOptions | undefined;
    category?: "video" | "audio" | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<BoundedPrefixResolution> {
  options.signal?.throwIfAborted();
  const checked = assertMediaDownloadAllowed(
    url,
    "none",
    options.pageUrl,
    options.urlPolicy,
  );
  if (!checked.ok) throw checked.error;

  const { fetchBoundedMediaRange } = await import(
    "../protocols/progressive/progressive-source"
  );
  const rangeResult = await fetchBoundedMediaRange(
    checked.url.href,
    { start: 0, end: MAX_PREFIX_INSPECT_BYTES - 1 },
    MAX_PREFIX_INSPECT_BYTES,
    options.signal,
    { ...options.urlPolicy, timeoutMs: options.timeoutMs },
  );

  if (rangeResult.bytes.byteLength === 0) {
    throw createVideoError("INVALID_MEDIA", "empty_candidate_prefix");
  }

  if (hasMp4ProtectionBoxes(rangeResult.bytes)) {
    const resolution = classifyMediaSourceEvidence({
      url: checked.url.href,
      pageUrl: options.pageUrl,
      contentType: rangeResult.contentType,
      category: options.category,
      headerBytes: rangeResult.bytes,
    });
    return {
      resolution,
      totalLength: rangeResult.totalLength,
      contentType: rangeResult.contentType,
    };
  }

  const textPrefix = new TextDecoder("utf-8", { fatal: false }).decode(
    rangeResult.bytes.subarray(0, Math.min(rangeResult.bytes.byteLength, 2048)),
  );

  const resolution = classifyMediaSourceEvidence({
    url: checked.url.href,
    pageUrl: options.pageUrl,
    contentType: rangeResult.contentType,
    category: options.category,
    headerBytes: rangeResult.bytes,
    totalLength: rangeResult.totalLength,
    bodyPrefix: textPrefix,
  });

  if (resolution.isSegment || resolution.isInitSegment) {
    throw createVideoError(
      "UNSUPPORTED_CONTAINER",
      resolution.isInitSegment
        ? "init_segment_not_standalone"
        : "media_segment_not_standalone",
    );
  }

  if (!resolution.validated) {
    const reason = resolution.rejectionReason ?? "unrecognized_media_prefix";
    if (
      reason === "image_payload_not_media" ||
      reason === "non_media_text_payload"
    ) {
      throw createVideoError("INVALID_MEDIA", reason);
    }
    throw createVideoError("INVALID_MEDIA", reason);
  }

  return {
    resolution,
    totalLength: rangeResult.totalLength,
    contentType: rangeResult.contentType,
  };
}
