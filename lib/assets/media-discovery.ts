import type {
  AcquisitionAttempt,
  Asset,
  AssetFormat,
  MediaStatus,
} from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import { classifyExtendedExtension, extendedFormat } from "./extended-formats";
import { isLocalBlobUrl } from "./local";
import { isMediaFile, MEDIA_MIME } from "./media";
import { assetFilename, MAX_MEDIA_BYTES } from "./resource";
import {
  describeRead,
  processObservedResult,
  readObservedResource,
} from "./resource-reader";

export interface DomMedia {
  url: string;
  /** Document-scoped internal element identity for srcObject media (never a downloadable URL). */
  elementId?: string;
  format: AssetFormat;
  category: "audio" | "video";
  /** Advisory MIME observed from DOM <source> or Resource Timing (never proof of validity). */
  observedMime?: string;
  duration?: number;
  poster?: string;
  observedSize?: number;
  status?: MediaStatus;
  dimensions?: { width: number; height: number };
  isMediaStream?: boolean;
  isSrcObject?: boolean;
  httpStatus?: number;
}

const DOM_MEDIA_EXTENSIONS: Record<string, AssetFormat> = {
  mp3: "mp3",
  wav: "wav",
  m4a: "m4a",
  ogg: "ogg",
  opus: "ogg",
  flac: "flac",
  mp4: "mp4",
  webm: "webm",
  mov: "mov",
  m3u8: "hls",
  mpd: "dash",
};

const AUDIO_FORMATS = new Set<AssetFormat>([
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "flac",
  "aac",
  "wma",
  "aiff",
  "amr",
  "caf",
  "ac3",
  "mid",
  "ape",
  "wv",
  "dsf",
  "dff",
  "m4b",
]);

/**
 * Normalizes an advisory MIME string to its base `type/subtype` token.
 * Returns undefined for invalid, overly long, or non-MIME strings.
 */
export function normalizeObservedMediaMime(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 128) return undefined;
  const base = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base)) return undefined;
  return base;
}

/**
 * Maps a known FrilLens media AssetFormat back to a canonical advisory MIME type
 * so format evidence is never lost across the Asset -> VideoAsset boundary.
 */
export function formatToObservedMime(format: AssetFormat): string | undefined {
  if (format === "hls") return "application/vnd.apple.mpegurl";
  if (format === "dash") return "application/dash+xml";
  if (isMediaFile(format)) return MEDIA_MIME[format];
  return undefined;
}

function parseHttpMediaUrl(raw: string): string | undefined {
  if (!raw || raw.length > 8192) return undefined;
  try {
    const parsed = new URL(raw);
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
}

function parseMediaDimensions(
  value: unknown,
): { width: number; height: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { width, height } = value as Record<string, unknown>;
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0 &&
    width <= 16384 &&
    height <= 16384
  ) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  return undefined;
}

/**
 * Merges newly observed DOM/Timing media evidence into an existing Asset
 * without losing protection status, unresolved MSE status, or upgrading
 * unverified discovery metadata into confirmed validation.
 */
export function mergeObservedMediaAsset(
  existing: Asset,
  item: DomMedia,
  observedSize: number | undefined,
): Asset {
  const isManifestPromotion =
    existing.format === "unknown" &&
    (item.format === "hls" || item.format === "dash");
  const isProgressivePromotion =
    existing.format === "unknown" &&
    existing.mediaStatus !== "protected" &&
    existing.mediaStatus !== "unresolved_stream" &&
    existing.mediaStatus !== "stream_manifest" &&
    (isMediaFile(item.format) || Boolean(extendedFormat(item.format)));

  const nextProtected =
    item.status === "protected" || existing.mediaStatus === "protected";
  const nextUnresolvedStream =
    !nextProtected &&
    (item.status === "unresolved_stream" ||
      existing.mediaStatus === "unresolved_stream");

  const nextObservedMime = item.observedMime ?? existing.observedMime;
  const nextPlaybackHint = item.isMediaStream
    ? ("media_stream" as const)
    : (existing.mediaPlaybackHint ??
      (item.isSrcObject ? ("src_object" as const) : undefined));
  const nextHttpStatus = item.httpStatus ?? existing.observedHttpStatus;

  return {
    ...existing,
    ...(item.duration ? { duration: item.duration } : {}),
    ...(item.dimensions ? { dimensions: item.dimensions } : {}),
    ...(item.poster ? { poster: item.poster } : {}),
    ...(nextObservedMime ? { observedMime: nextObservedMime } : {}),
    ...(nextPlaybackHint ? { mediaPlaybackHint: nextPlaybackHint } : {}),
    ...(nextHttpStatus !== undefined
      ? { observedHttpStatus: nextHttpStatus }
      : {}),
    ...(observedSize &&
    !isManifestPromotion &&
    existing.format !== "hls" &&
    existing.format !== "dash"
      ? { observedSize }
      : {}),
    ...(isManifestPromotion
      ? {
          format: item.format,
          name: item.url
            ? assetFilename(new URL(item.url), item.format)
            : existing.name,
          mediaStatus: "stream_manifest" as const,
          readable: false,
        }
      : {}),
    ...(isProgressivePromotion
      ? {
          format: item.format,
          category: item.category,
          name:
            item.url && !item.url.startsWith("blob:")
              ? assetFilename(new URL(item.url), item.format)
              : existing.name,
        }
      : {}),
    ...(nextUnresolvedStream
      ? {
          mediaStatus: "unresolved_stream" as const,
          readable: false,
        }
      : {}),
    ...(nextProtected
      ? {
          mediaStatus: "protected" as const,
          readable: false,
          status: "source_unavailable" as const,
        }
      : {}),
  };
}

export function mediaIdentityKey(
  item: Pick<DomMedia, "url" | "elementId">,
): string {
  if (item.url) return item.url;
  if (item.elementId) return `element:${item.elementId}`;
  return "";
}

export function isNonReadableMediaStatus(
  status: MediaStatus | undefined,
): boolean {
  return (
    status === "protected" ||
    status === "stream_manifest" ||
    status === "unresolved_stream"
  );
}

/**
 * Evaluates whether an observed media item satisfies existing source-admission,
 * origin, protection, and format policies for local/CORS acquisition.
 * Never returns true merely because MIME metadata was observed.
 */
export function canAttemptMediaAcquisition(params: {
  format: AssetFormat;
  mediaStatus: MediaStatus | undefined;
  url: URL | null;
  isBlob: boolean;
  origin: string;
  external: boolean;
}): boolean {
  const { format, mediaStatus, url, isBlob, origin, external } = params;
  if (isNonReadableMediaStatus(mediaStatus)) return false;
  if (isBlob) return true;
  return Boolean(
    !mediaStatus &&
      url &&
      (isMediaFile(format) || extendedFormat(format)) &&
      (url.origin === origin || external),
  );
}

/**
 * Transitions a document-local `stream_or_blob` media asset to `unresolved_stream`
 * when a local Blob fetch fails (typical for MSE MediaSource object URLs).
 * Never downgrades a `protected` asset.
 */
export function markBlobMediaAsUnresolvedStream(asset: Asset): Asset {
  if (asset.mediaStatus === "protected") return asset;
  const { status: _prevStatus, diagnostic: _prevDiag, ...rest } = asset;
  return {
    ...rest,
    mediaStatus: "unresolved_stream",
    readable: false,
  };
}

export function createObservedMediaAsset(params: {
  id: number;
  item: DomMedia;
  url: URL | null;
  isBlob: boolean;
  canAttempt: boolean;
  observedSize: number | undefined;
}): Asset {
  const { id, item, url, isBlob, canAttempt, observedSize } = params;
  return {
    id,
    name: url ? assetFilename(url, item.format) : `${item.category}-${id}`,
    category: item.category,
    ...(item.duration ? { duration: item.duration } : {}),
    format: item.format,
    size: null,
    ...(observedSize ? { observedSize } : {}),
    ...(item.poster ? { poster: item.poster } : {}),
    readable: canAttempt,
    ...(item.status ? { mediaStatus: item.status } : {}),
    ...(item.isMediaStream
      ? { mediaPlaybackHint: "media_stream" as const }
      : item.isSrcObject
        ? { mediaPlaybackHint: "src_object" as const }
        : {}),
    ...(item.httpStatus !== undefined
      ? { observedHttpStatus: item.httpStatus }
      : {}),
    ...(item.observedMime ? { observedMime: item.observedMime } : {}),
    ...(item.dimensions ? { dimensions: item.dimensions } : {}),
    sources: isBlob ? ["dom", "blob"] : ["dom"],
  };
}

export function createObservedMediaReader(params: {
  id: number;
  item: DomMedia;
  url: URL | null;
  isBlob: boolean;
  origin: string;
  external: boolean;
  target: chrome.scripting.InjectionTarget;
  op: { isCurrent: () => boolean; signal: AbortSignal };
  assets: Map<number, Asset>;
  readers: Map<number, unknown>;
  mediaSources: Map<number, string>;
  recordedProvider:
    | {
        read: (
          scope: never,
          request: { url: string; media?: true },
          signal: AbortSignal,
        ) => Promise<{
          mime?: unknown;
          body?: unknown;
          reason?: unknown;
        } | null>;
      }
    | undefined;
  recordedScope: unknown;
  withTimeout: <T>(
    promise: Promise<T>,
    ms: number,
    signal: AbortSignal,
  ) => Promise<T>;
  recordAttempt: (id: number, attempt: AcquisitionAttempt) => void;
  emitAssets: () => void;
}) {
  const {
    id,
    item,
    url,
    isBlob,
    origin,
    external,
    target,
    op,
    assets,
    readers,
    mediaSources,
    recordedProvider,
    recordedScope,
    withTimeout,
    recordAttempt,
    emitAssets,
  } = params;
  return async () => {
    if (!op.isCurrent()) throw new Error("unavailable");
    const currentFormat = assets.get(id)?.format ?? item.format;
    if (isBlob) {
      const res = await withTimeout(
        chrome.scripting.executeScript({
          target,
          func: readObservedResource,
          args: [item.url, MAX_MEDIA_BYTES, origin, false],
        }),
        10000,
        op.signal,
      );
      if (!op.isCurrent()) throw new Error("unavailable");
      const blobResult = res[0]?.result;
      if (
        downgradeFailedBlobMediaAsset(id, blobResult?.reason, {
          assets,
          readers,
          mediaSources,
        })
      )
        emitAssets();
      return processObservedResult(
        blobResult ?? {},
        currentFormat,
        "media",
        op.signal,
      );
    }
    if (!url) throw new Error("unavailable");
    if (recordedProvider && recordedScope) {
      const body = await recordedProvider.read(
        recordedScope as never,
        { url: url.href, media: true },
        op.signal,
      );
      if (!op.isCurrent()) throw new Error("unavailable");
      if (body)
        return processObservedResult(body, currentFormat, "media", op.signal);
    }
    const res = await withTimeout(
      chrome.scripting.executeScript({
        target,
        func: readObservedResource,
        args: [url.href, MAX_MEDIA_BYTES, origin, external],
      }),
      10000,
      op.signal,
    );
    if (!op.isCurrent()) throw new Error("unavailable");
    const data = res[0]?.result;
    let outcome: AcquisitionAttempt["outcome"] = "unavailable";
    try {
      const result = await processObservedResult(
        data ?? {},
        currentFormat,
        "media",
        op.signal,
      );
      outcome = "available";
      return result;
    } catch (error) {
      if (data?.body) outcome = "rejected";
      throw error;
    } finally {
      recordAttempt(id, describeRead("page_cors", outcome, data));
      const current = assets.get(id);
      const size =
        data && "observedSize" in data
          ? data.observedSize
          : data?.status === 200 && "size" in data
            ? data.size
            : undefined;
      if (
        op.isCurrent() &&
        current &&
        typeof size === "number" &&
        Number.isSafeInteger(size) &&
        size > 0
      ) {
        assets.set(id, { ...current, observedSize: size });
      }
    }
  };
}

export function downgradeFailedBlobMediaAsset(
  id: number,
  reason: unknown,
  state: {
    assets: Map<number, Asset>;
    readers: Map<number, unknown>;
    mediaSources: Map<number, string>;
  },
): boolean {
  if (reason !== "fetch_failed_or_blocked") return false;
  const latest = state.assets.get(id);
  if (latest?.mediaStatus !== "stream_or_blob") return false;
  state.assets.set(id, markBlobMediaAsUnresolvedStream(latest));
  state.readers.delete(id);
  state.mediaSources.delete(id);
  return true;
}

export function parseDomMediaList(value: unknown): DomMedia[] {
  if (!Array.isArray(value)) return [];
  const results = new Map<string, DomMedia>();
  for (const item of value.slice(0, 100)) {
    if (!item || typeof item !== "object") continue;
    const {
      url: raw,
      elementId: rawElementId,
      type,
      status,
      dimensions,
      category,
      duration,
      poster,
      observedSize,
      isMediaStream,
      isSrcObject,
      httpStatus,
    } = item as Record<string, unknown>;
    if (typeof raw !== "string" || raw.length > 8192) continue;
    const elementId =
      typeof rawElementId === "string" &&
      /^srcobj-(?:snap-)?\d{1,6}$/.test(rawElementId)
        ? rawElementId
        : undefined;
    const url = parseHttpMediaUrl(raw) ?? (isLocalBlobUrl(raw) ? raw : "");
    if (
      !url &&
      (raw ||
        (status !== "stream_or_blob" &&
          status !== "unresolved_stream" &&
          status !== "protected"))
    ) {
      continue;
    }
    let path = "";
    if (url && !url.startsWith("blob:")) {
      path = new URL(url).pathname.toLowerCase();
    }
    const normalizedMime = normalizeObservedMediaMime(type);
    const classification = normalizedMime
      ? classifyAssetMimeType(normalizedMime)
      : null;
    const extension = path.includes(".") ? (path.split(".").pop() ?? "") : "";
    const format: AssetFormat =
      classification?.category === "video" ||
      classification?.category === "audio"
        ? classification.format
        : ((Object.hasOwn(DOM_MEDIA_EXTENSIONS, extension)
            ? DOM_MEDIA_EXTENSIONS[extension]
            : undefined) ??
          classifyExtendedExtension(extension)?.format ??
          "unknown");

    const mediaStatus: MediaStatus | undefined =
      status === "protected"
        ? "protected"
        : format === "hls" || format === "dash"
          ? "stream_manifest"
          : status === "unresolved_stream" || !url
            ? "unresolved_stream"
            : status === "stream_or_blob" || url.startsWith("blob:")
              ? "stream_or_blob"
              : undefined;

    const mapKey = url || (elementId ? `element:${elementId}` : "");
    const current = results.get(mapKey);
    if (!current && results.size >= 50) continue;
    if (
      current?.status === "protected" ||
      (current &&
        mediaStatus !== "protected" &&
        mediaStatus !== "unresolved_stream" &&
        (format === "unknown" ||
          (current.status === "stream_manifest" &&
            mediaStatus !== "stream_manifest")))
    ) {
      continue;
    }
    const dims = parseMediaDimensions(dimensions);
    const posterUrl =
      typeof poster === "string" ? parseHttpMediaUrl(poster) : undefined;
    const isManifest = format === "hls" || format === "dash";
    results.set(mapKey, {
      ...current,
      url,
      ...(elementId && !url ? { elementId } : {}),
      format,
      category:
        classification?.category === "audio" ||
        category === "audio" ||
        AUDIO_FORMATS.has(format)
          ? "audio"
          : "video",
      ...(normalizedMime ? { observedMime: normalizedMime } : {}),
      ...(typeof duration === "number" &&
      Number.isFinite(duration) &&
      duration > 0 &&
      duration <= 86400
        ? { duration }
        : {}),
      ...(posterUrl ? { poster: posterUrl } : {}),
      ...(!isManifest &&
      typeof observedSize === "number" &&
      Number.isSafeInteger(observedSize) &&
      observedSize > 0
        ? { observedSize }
        : {}),
      ...(mediaStatus ? { status: mediaStatus } : {}),
      ...(dims ? { dimensions: dims } : {}),
      ...(isMediaStream === true ? { isMediaStream: true } : {}),
      ...(isSrcObject === true ? { isSrcObject: true } : {}),
      ...(typeof httpStatus === "number" &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
        ? { httpStatus }
        : {}),
    });
  }
  return [...results.values()];
}
