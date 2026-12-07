import type {
  AudioTrack,
  SubtitleTrack,
  VideoAsset,
  VideoContainerFormat,
  VideoProtocol,
  VideoVariant,
} from "../../../types/video";
import {
  computeMediaCapabilities,
  detectVideoFormat,
} from "../inspection/format-detector";
import { computeAspectRatio } from "../inspection/video-metadata";
import { sanitizeVideoFilename } from "../security/media-policy";
import { detectProtectedMedia } from "../security/protected-media-detector";
import {
  detectManifestKind,
  isLikelyMediaSegmentUrl,
} from "./manifest-detector";
import { classifyMediaSourceEvidence } from "./source-resolution";

export interface ObservedMediaRecord {
  url: string;
  tabId: number;
  frameId?: number | undefined;
  pageUrl?: string | undefined;
  origin?: string | undefined;
  title?: string | undefined;
  category?: "video" | "audio" | undefined;
  contentType?: string | undefined;
  contentDisposition?: string | undefined;
  contentRange?: string | undefined;
  contentLength?: number | undefined;
  duration?: number | undefined;
  posterUrl?: string | undefined;
  dimensions?: { width: number; height: number } | undefined;
  hasMediaKeys?: boolean | undefined;
  encryptedEventSeen?: boolean | undefined;
  manifestUrl?: string | undefined;
  representationId?: string | undefined;
  initSegmentUrl?: string | undefined;
  domElementId?: string | undefined;
  linkedAssetId?: number | undefined;
  variants?: VideoVariant[] | undefined;
  audioTracks?: AudioTrack[] | undefined;
  subtitleTracks?: SubtitleTrack[] | undefined;
  isLive?: boolean | undefined;
  hlsEncryptionMethod?: string | undefined;
  dashContentProtectionSchemes?: string[] | undefined;
  mediaStatus?:
    | "protected"
    | "stream_manifest"
    | "stream_or_blob"
    | "unresolved_stream"
    | undefined;
}

function stableId(prefix: string, key: string): string {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}-${(hash >>> 0).toString(36)}`;
}

function filenameFromUrl(url: string, container: VideoContainerFormat): string {
  try {
    const parsed = new URL(url);
    const leaf = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
    const ext =
      container === "hls" ||
      container === "dash" ||
      container === "fmp4" ||
      container === "cmaf"
        ? "mp4"
        : container === "webm_audio"
          ? "webm"
          : container === "unknown"
            ? "mp4"
            : container;
    return sanitizeVideoFilename(leaf || "video", ext);
  } catch {
    return sanitizeVideoFilename("video", "mp4");
  }
}

function directoryKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    const slash = parsed.pathname.lastIndexOf("/");
    return `${parsed.origin}${slash >= 0 ? parsed.pathname.slice(0, slash + 1) : "/"}`;
  } catch {
    return null;
  }
}

/**
 * Groups observed DOM and network media records into logical VideoAsset entries.
 *
 * Grouping rules:
 * - Preserves exact URLs including meaningful query parameters.
 * - Associates streaming segments with their parent manifest (by manifestUrl,
 *   initSegmentUrl, or same-origin manifest directory) instead of emitting
 *   hundreds of segment cards.
 * - Does NOT merge unrelated videos merely because they share an origin or timestamp.
 */
export function groupObservedMedia(
  records: readonly ObservedMediaRecord[],
): VideoAsset[] {
  const groups = new Map<string, VideoAsset>();
  const manifestDirIndex = new Map<string, string | null>();
  const initSegmentIndex = new Map<string, string>();
  const pendingSegments: ObservedMediaRecord[] = [];
  const now = Date.now();

  // Pass 1: Process manifests and standalone progressive/blob videos first.
  for (const record of records) {
    const manifestKind = detectManifestKind({
      url: record.url,
      contentType: record.contentType,
    });
    const isSegment =
      !manifestKind &&
      isLikelyMediaSegmentUrl(
        record.url,
        record.contentType,
        record.contentRange,
      );

    if (isSegment) {
      pendingSegments.push(record);
      continue;
    }

    const resolution = classifyMediaSourceEvidence({
      url: record.url,
      pageUrl: record.pageUrl,
      contentType: record.contentType,
      contentDisposition: record.contentDisposition,
      contentRange: record.contentRange,
      category: record.category,
      mediaStatus: record.mediaStatus,
      hasMediaKeys: record.hasMediaKeys,
      encryptedEventSeen: record.encryptedEventSeen,
      hlsEncryptionMethod: record.hlsEncryptionMethod,
      dashContentProtectionSchemes: record.dashContentProtectionSchemes,
    });

    const detected = detectVideoFormat({
      url: record.url,
      contentType: record.contentType,
      contentDisposition: record.contentDisposition,
    });

    const protocol: VideoProtocol =
      resolution.protocol === "mse"
        ? "mse"
        : (manifestKind ?? detected.protocol);
    const container: VideoContainerFormat =
      protocol === "mse" ? "unknown" : (manifestKind ?? detected.container);

    // Grouping key: exact manifestUrl or exact source URL + tab/frame scope.
    // Query parameters are preserved so distinct signed/ID URLs never collide.
    const identityUrl = record.manifestUrl || record.url;
    const groupKey = `${record.tabId}:${record.frameId ?? 0}:${identityUrl}`;

    const protection = detectProtectedMedia({
      url: record.url,
      pageUrl: record.pageUrl,
      hasMediaKeys: record.hasMediaKeys,
      encryptedEventSeen: record.encryptedEventSeen,
      hlsEncryptionMethod: record.hlsEncryptionMethod,
      dashContentProtectionSchemes: record.dashContentProtectionSchemes,
    });

    const existing = groups.get(groupKey);
    if (existing) {
      if (record.posterUrl && !existing.posterUrl) {
        existing.posterUrl = record.posterUrl;
        existing.thumbnailStatus = "poster";
      }
      if (record.duration && !existing.duration) {
        existing.duration = record.duration;
        existing.metadata.duration = record.duration;
      }
      if (record.dimensions && !existing.dimensions) {
        existing.dimensions = record.dimensions;
        existing.metadata.width = record.dimensions.width;
        existing.metadata.height = record.dimensions.height;
        existing.metadata.aspectRatio = computeAspectRatio(
          record.dimensions.width,
          record.dimensions.height,
        );
      }
      if (record.contentLength && !existing.fileSize) {
        existing.fileSize = record.contentLength;
        existing.metadata.fileSize = record.contentLength;
      }
      if (
        record.linkedAssetId !== undefined &&
        !existing.linkedAssetIds.includes(record.linkedAssetId)
      ) {
        existing.linkedAssetIds.push(record.linkedAssetId);
      }
      if (protection.blocked && existing.protectionStatus === "none") {
        existing.protectionStatus = protection.status;
        existing.protectionReason = protection.reason;
        existing.validationStatus = "blocked";
      }
      if (record.variants?.length) {
        mergeVariants(existing.variants, record.variants);
      }
      if (record.audioTracks?.length) {
        mergeAudioTracks(existing.audioTracks, record.audioTracks);
      }
      if (record.subtitleTracks?.length) {
        mergeSubtitles(existing.subtitleTracks, record.subtitleTracks);
      }
      existing.capabilities = computeMediaCapabilities({
        protocol: existing.protocol,
        container: existing.container,
        protectionStatus: existing.protectionStatus,
        isLive: existing.isLive,
        hasSeparateAudio: existing.audioTracks.length > 0,
      });
      existing.updatedAt = now;
      continue;
    }

    const variants: VideoVariant[] = record.variants
      ? [...record.variants]
      : protocol === "progressive" || protocol === "blob"
        ? [
            {
              id: stableId("var", record.url),
              label: record.dimensions?.height
                ? `${record.dimensions.height}p`
                : container.toUpperCase(),
              url: record.url,
              container,
              mimeType: record.contentType || detected.mimeType,
              width: record.dimensions?.width,
              height: record.dimensions?.height,
              estimatedBytes: record.contentLength,
            },
          ]
        : [];

    const audioTracks: AudioTrack[] = record.audioTracks
      ? [...record.audioTracks]
      : [];
    const subtitleTracks: SubtitleTrack[] = record.subtitleTracks
      ? [...record.subtitleTracks]
      : [];

    const capabilities = computeMediaCapabilities({
      protocol,
      container,
      protectionStatus: protection.status,
      isLive: record.isLive,
      hasSeparateAudio: audioTracks.length > 0,
    });

    const asset: VideoAsset = {
      id: stableId("vid", groupKey),
      tabId: record.tabId,
      frameId: record.frameId,
      origin: record.origin,
      pageUrl: record.pageUrl,
      title: record.title,
      filename: filenameFromUrl(identityUrl, container),
      sourceUrl: record.url,
      ...(manifestKind ? { manifestUrl: record.url } : {}),
      ...(record.posterUrl ? { posterUrl: record.posterUrl } : {}),
      protocol,
      container,
      ...(record.duration ? { duration: record.duration } : {}),
      ...(record.isLive !== undefined ? { isLive: record.isLive } : {}),
      ...(record.contentLength ? { fileSize: record.contentLength } : {}),
      ...(record.dimensions ? { dimensions: record.dimensions } : {}),
      variants,
      audioTracks,
      subtitleTracks,
      metadata: {
        container,
        mimeType: record.contentType || detected.mimeType,
        fileSize: record.contentLength,
        width: record.dimensions?.width,
        height: record.dimensions?.height,
        duration: record.duration,
        aspectRatio: computeAspectRatio(
          record.dimensions?.width,
          record.dimensions?.height,
        ),
        isLive: record.isLive,
        validationScope: manifestKind ? "manifest" : "none",
      },
      protectionStatus: protection.status,
      ...(protection.reason ? { protectionReason: protection.reason } : {}),
      validationStatus: protection.blocked ? "blocked" : "unknown",
      thumbnailStatus: record.posterUrl ? "poster" : "idle",
      capabilities,
      linkedAssetIds:
        record.linkedAssetId !== undefined ? [record.linkedAssetId] : [],
      observedSegmentCount: 0,
      discoveredAt: now,
      updatedAt: now,
    };

    groups.set(groupKey, asset);

    if (manifestKind) {
      const dir = directoryKey(record.url);
      if (dir) {
        const dirKey = `${record.tabId}:${record.frameId ?? 0}:${dir}`;
        const existingDirOwner = manifestDirIndex.get(dirKey);
        if (existingDirOwner === undefined) {
          manifestDirIndex.set(dirKey, groupKey);
        } else if (existingDirOwner !== groupKey) {
          // Two independent manifests share a directory: never guess segment ownership.
          manifestDirIndex.set(dirKey, null);
        }
      }
      for (const v of variants) {
        if (v.initSegmentUrl) {
          initSegmentIndex.set(
            `${record.tabId}:${record.frameId ?? 0}:${v.initSegmentUrl}`,
            groupKey,
          );
        }
      }
    }
  }

  // Pass 2: Attach observed media segments to their parent manifest/asset.
  // Orphan segments without a parent manifest are never exploded into individual video cards.
  for (const seg of pendingSegments) {
    let targetKey: string | undefined;
    if (seg.manifestUrl) {
      targetKey = `${seg.tabId}:${seg.frameId ?? 0}:${seg.manifestUrl}`;
    } else if (seg.initSegmentUrl) {
      targetKey = initSegmentIndex.get(
        `${seg.tabId}:${seg.frameId ?? 0}:${seg.initSegmentUrl}`,
      );
    }
    if (!targetKey) {
      const dir = directoryKey(seg.url);
      if (dir) {
        targetKey =
          manifestDirIndex.get(`${seg.tabId}:${seg.frameId ?? 0}:${dir}`) ??
          undefined;
      }
    }
    const parent = targetKey ? groups.get(targetKey) : undefined;
    if (parent) {
      parent.observedSegmentCount++;
      if (
        seg.linkedAssetId !== undefined &&
        !parent.linkedAssetIds.includes(seg.linkedAssetId)
      ) {
        parent.linkedAssetIds.push(seg.linkedAssetId);
      }
    }
  }

  return [...groups.values()];
}

function mergeVariants(target: VideoVariant[], incoming: VideoVariant[]) {
  const seen = new Set(
    target.map((v) => `${v.url}|${v.representationId ?? ""}`),
  );
  for (const item of incoming) {
    const key = `${item.url}|${item.representationId ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      target.push(item);
    }
  }
}

function mergeAudioTracks(target: AudioTrack[], incoming: AudioTrack[]) {
  const seen = new Set(
    target.map(
      (t) =>
        `${t.url ?? ""}|${t.groupId ?? ""}|${t.language ?? ""}|${t.representationId ?? ""}`,
    ),
  );
  for (const item of incoming) {
    const key = `${item.url ?? ""}|${item.groupId ?? ""}|${item.language ?? ""}|${item.representationId ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      target.push(item);
    }
  }
}

function mergeSubtitles(target: SubtitleTrack[], incoming: SubtitleTrack[]) {
  const seen = new Set(target.map((s) => s.url));
  for (const item of incoming) {
    if (!seen.has(item.url)) {
      seen.add(item.url);
      target.push(item);
    }
  }
}
