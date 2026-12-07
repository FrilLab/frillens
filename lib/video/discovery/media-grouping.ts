import type {
  CooperativeTransportStats,
  EvidenceProvenance,
} from "../../../types/media-evidence";
import type {
  AudioTrack,
  SubtitleTrack,
  VideoAsset,
  VideoContainerFormat,
  VideoProtocol,
  VideoVariant,
} from "../../../types/video";
import { computeMediaCapabilities } from "../inspection/format-detector";
import { computeAspectRatio } from "../inspection/video-metadata";
import { containerFileExtension } from "../processing/codec-compat";
import { sanitizeVideoFilename } from "../security/media-policy";
import { mergeMediaEvidence } from "./evidence-merge";
import { buildMediaEvidence } from "./media-evidence";
import { classifyMediaSourceEvidence } from "./source-resolution";

export interface ObservedMediaRecord {
  url: string;
  tabId: number;
  windowId?: number | undefined;
  frameId?: number | undefined;
  documentId?: string | undefined;
  generation?: string | undefined;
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
  isSrcObject?: boolean | undefined;
  isMediaStream?: boolean | undefined;
  fromMediaElement?: boolean | undefined;
  httpResponseObserved?: boolean | undefined;
  httpStatus?: number | undefined;
  cooperativeStats?: CooperativeTransportStats | undefined;
  provenance?: readonly EvidenceProvenance[] | undefined;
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
    const ext = containerFileExtension(container);
    if (!ext) {
      // Never fabricate a misleading .mp4 extension when container is unknown.
      const cleaned = (leaf || "video")
        .replace(/[^\w.-]+/g, "_")
        .replace(/^\.+|\.+$/g, "")
        .slice(0, 96);
      return cleaned || "video";
    }
    return sanitizeVideoFilename(leaf || "video", ext);
  } catch {
    return container === "unknown"
      ? "video"
      : sanitizeVideoFilename("video", "mp4");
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

  // Pass 1: Process manifests and standalone progressive/blob/mse videos first
  // using classifyMediaSourceEvidence() as the single authoritative classifier.
  for (const record of records) {
    const sourceEvidence = {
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
      isSrcObject: record.isSrcObject,
      isLiveDuration: record.isLive,
    };
    const resolution = classifyMediaSourceEvidence(sourceEvidence);

    if (resolution.isSegment) {
      pendingSegments.push(record);
      continue;
    }

    const protocol: VideoProtocol = resolution.protocol;
    const container: VideoContainerFormat = resolution.container;
    const isManifest = protocol === "hls" || protocol === "dash";
    const protection = resolution.protection;

    // Grouping key: exact manifestUrl or exact source URL + tab/frame scope.
    // Query parameters are preserved so distinct signed/ID URLs never collide.
    const identityUrl =
      record.manifestUrl ||
      record.url ||
      (record.domElementId ? `element:${record.domElementId}` : "");
    const groupKey = `${record.tabId}:${record.frameId ?? 0}:${identityUrl}`;

    const recordEvidence = buildMediaEvidence({
      identity: {
        tabId: record.tabId,
        windowId: record.windowId,
        frameId: record.frameId ?? 0,
        documentId: record.documentId,
        origin: record.origin,
        generation: record.generation,
        sourceKey: identityUrl,
        elementId: record.domElementId,
      },
      source: sourceEvidence,
      resolution,
      provenance: record.provenance,
      fromMediaElement: record.fromMediaElement ?? Boolean(record.domElementId),
      isMediaStream: record.isMediaStream,
      cooperativeStats: record.cooperativeStats,
      httpResponseObserved:
        record.httpResponseObserved ??
        Boolean(
          record.contentType || record.contentLength || record.httpStatus,
        ),
      httpStatus: record.httpStatus,
      duration: record.duration,
      dimensions: record.dimensions,
      observedBytes: record.contentLength,
      isLive: record.isLive,
      now,
    });

    const existing = groups.get(groupKey);
    if (existing) {
      if (existing.evidence) {
        const merged = mergeMediaEvidence(existing.evidence, recordEvidence);
        if (!merged.accepted) {
          continue;
        }
        existing.evidence = merged.merged;
      } else {
        existing.evidence = recordEvidence;
      }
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
      if (record.contentLength && !existing.fileSize && !isManifest) {
        existing.fileSize = record.contentLength;
        existing.metadata.fileSize = record.contentLength;
      }
      if (
        record.linkedAssetId !== undefined &&
        !existing.linkedAssetIds.includes(record.linkedAssetId)
      ) {
        existing.linkedAssetIds.push(record.linkedAssetId);
      }
      // Protection status is monotonic: never downgrade protected media.
      if (protection.blocked && existing.protectionStatus === "none") {
        existing.protectionStatus = protection.status;
        existing.protectionReason = protection.reason;
        existing.validationStatus = "blocked";
      }
      // Never downgrade MSE/unresolved or protected media based on weaker evidence.
      // Only promote unknown -> stronger resolved protocol/container when unprotected.
      if (
        existing.protectionStatus === "none" &&
        existing.protocol === "unknown" &&
        protocol !== "unknown"
      ) {
        existing.protocol = protocol;
        existing.container = container;
        existing.filename = filenameFromUrl(identityUrl, container);
        existing.metadata.container = container;
        if (resolution.mimeType) {
          existing.metadata.mimeType = resolution.mimeType;
        }
        if (isManifest) {
          existing.manifestUrl = record.url;
          existing.metadata.validationScope = "manifest";
        } else if (
          (protocol === "progressive" || protocol === "blob") &&
          existing.variants.length === 0
        ) {
          existing.variants.push({
            id: stableId("var", record.url),
            label: existing.dimensions?.height
              ? `${existing.dimensions.height}p`
              : container.toUpperCase(),
            url: record.url,
            container,
            mimeType: resolution.mimeType ?? record.contentType,
            width: existing.dimensions?.width,
            height: existing.dimensions?.height,
            estimatedBytes: existing.fileSize,
          });
        }
      } else if (
        existing.protectionStatus === "none" &&
        protocol === "mse" &&
        existing.protocol === "blob"
      ) {
        // Upgrade provisional blob to MSE unresolved stream (monotonic).
        existing.protocol = "mse";
        existing.container = "unknown";
        existing.variants = [];
        existing.metadata.container = "unknown";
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
              mimeType: resolution.mimeType ?? record.contentType,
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
      ...(isManifest ? { manifestUrl: record.url } : {}),
      ...(record.posterUrl ? { posterUrl: record.posterUrl } : {}),
      protocol,
      container,
      ...(record.duration ? { duration: record.duration } : {}),
      ...(record.isLive !== undefined ? { isLive: record.isLive } : {}),
      ...(record.contentLength && !isManifest
        ? { fileSize: record.contentLength }
        : {}),
      ...(record.dimensions ? { dimensions: record.dimensions } : {}),
      variants,
      audioTracks,
      subtitleTracks,
      metadata: {
        container,
        mimeType: resolution.mimeType ?? record.contentType,
        fileSize: isManifest ? undefined : record.contentLength,
        width: record.dimensions?.width,
        height: record.dimensions?.height,
        duration: record.duration,
        aspectRatio: computeAspectRatio(
          record.dimensions?.width,
          record.dimensions?.height,
        ),
        isLive: record.isLive,
        validationScope: isManifest ? "manifest" : "none",
      },
      protectionStatus: protection.status,
      ...(protection.reason ? { protectionReason: protection.reason } : {}),
      validationStatus: protection.blocked ? "blocked" : "unknown",
      thumbnailStatus: record.posterUrl ? "poster" : "idle",
      capabilities,
      evidence: recordEvidence,
      linkedAssetIds:
        record.linkedAssetId !== undefined ? [record.linkedAssetId] : [],
      observedSegmentCount: 0,
      discoveredAt: now,
      updatedAt: now,
    };

    groups.set(groupKey, asset);

    if (isManifest) {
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
