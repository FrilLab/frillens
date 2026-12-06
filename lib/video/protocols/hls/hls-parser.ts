import type {
  AudioTrack,
  ByteRange,
  MediaSegmentRef,
  SubtitleTrack,
  VideoContainerFormat,
  VideoVariant,
} from "../../../../types/video";
import {
  resolveManifestUrl,
  validateHlsManifestText,
} from "../../security/manifest-validation";
import { DEFAULT_VIDEO_BUDGET } from "../../security/media-policy";

export interface HlsEncryptionInfo {
  method: string;
  uri?: string | undefined;
  keyFormat?: string | undefined;
}

export interface HlsMasterPlaylist {
  kind: "master";
  url: string;
  variants: VideoVariant[];
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  encryption?: HlsEncryptionInfo;
}

export interface HlsMediaPlaylist {
  kind: "media";
  url: string;
  targetDuration: number;
  mediaSequence: number;
  playlistType?: "VOD" | "EVENT";
  isLive: boolean;
  hasEndList: boolean;
  totalDuration: number;
  segmentFormat: "ts" | "fmp4" | "unknown";
  segments: MediaSegmentRef[];
  encryption?: HlsEncryptionInfo;
}

export type ParsedHlsPlaylist = HlsMasterPlaylist | HlsMediaPlaylist;

/**
 * Structural RFC 8216 attribute-list parser.
 * Properly handles quoted strings containing commas or equals signs.
 */
export function parseHlsAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && (raw[i] === " " || raw[i] === "\t" || raw[i] === ",")) {
      i++;
    }
    if (i >= len) break;
    const keyStart = i;
    while (i < len && raw[i] !== "=" && raw[i] !== ",") i++;
    const key = raw.slice(keyStart, i).trim().toUpperCase();
    if (i >= len || raw[i] !== "=") {
      i++;
      continue;
    }
    i++; // skip '='
    let value = "";
    if (raw[i] === '"') {
      i++; // skip opening quote
      const valStart = i;
      while (i < len && raw[i] !== '"') {
        if (raw[i] === "\\" && i + 1 < len) i += 2;
        else i++;
      }
      value = raw.slice(valStart, i);
      if (raw[i] === '"') i++;
    } else {
      const valStart = i;
      while (i < len && raw[i] !== ",") i++;
      value = raw.slice(valStart, i).trim();
    }
    if (key) attrs[key] = value;
  }
  return attrs;
}

function parseByteRange(
  raw: string,
  previousEnd: number,
): ByteRange | undefined {
  const cleaned = raw.replace(/^"|"$/g, "").trim();
  const [lengthPart, offsetPart] = cleaned.split("@");
  const length = Number.parseInt(lengthPart ?? "", 10);
  if (!Number.isSafeInteger(length) || length <= 0) return undefined;
  const start =
    offsetPart !== undefined
      ? Number.parseInt(offsetPart, 10)
      : previousEnd >= 0
        ? previousEnd + 1
        : 0;
  if (!Number.isSafeInteger(start) || start < 0) return undefined;
  return { start, end: start + length - 1 };
}

function splitCodecs(codecsRaw?: string): {
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
} {
  if (!codecsRaw) return {};
  const parts = codecsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let videoCodec: string | undefined;
  let audioCodec: string | undefined;
  for (const codec of parts) {
    const lower = codec.toLowerCase();
    if (
      /^(?:mp4a|ac-3|ec-3|opus|flac|vorbis|alac|dts)/i.test(lower) &&
      !audioCodec
    ) {
      audioCodec = codec;
    } else if (!videoCodec) {
      videoCodec = codec;
    }
  }
  return { videoCodec, audioCodec };
}

function inferSegmentContainer(
  url: string,
  hasInitSegment: boolean,
): "ts" | "fmp4" | "unknown" {
  if (hasInitSegment) return "fmp4";
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (
      pathname.endsWith(".m4s") ||
      pathname.endsWith(".mp4") ||
      pathname.endsWith(".cmfv") ||
      pathname.endsWith(".cmfa")
    ) {
      return "fmp4";
    }
    if (pathname.endsWith(".ts") || pathname.endsWith(".m2ts")) {
      return "ts";
    }
  } catch {
    // ignore
  }
  return "ts";
}

function inferSubtitleFormat(url: string): SubtitleTrack["format"] {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith(".vtt") || pathname.endsWith(".webvtt")) return "vtt";
    if (pathname.endsWith(".srt")) return "srt";
    if (pathname.endsWith(".ttml") || pathname.endsWith(".xml")) return "ttml";
  } catch {
    // ignore
  }
  return "vtt";
}

function formatResolutionLabel(
  width?: number,
  height?: number,
  bandwidth?: number,
): string {
  if (height && height > 0) return `${height}p`;
  if (width && width > 0) return `${width}w`;
  if (bandwidth && bandwidth > 0) {
    return `${Math.round(bandwidth / 1000)} kbps`;
  }
  return "Auto";
}

export function parseHlsManifest(
  manifestText: string,
  manifestUrl: string,
  maxSegments = DEFAULT_VIDEO_BUDGET.maxManifestSegments,
): ParsedHlsPlaylist {
  const check = validateHlsManifestText(manifestText);
  if (!check.valid) {
    throw new Error(check.reason ?? "invalid_hls_manifest");
  }

  const lines = manifestText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isMaster = lines.some(
    (line) =>
      line.startsWith("#EXT-X-STREAM-INF:") ||
      line.startsWith("#EXT-X-I-FRAME-STREAM-INF:"),
  );

  if (isMaster) {
    return parseMasterPlaylist(lines, manifestUrl);
  }
  return parseMediaPlaylist(lines, manifestUrl, maxSegments);
}

function parseMasterPlaylist(
  lines: string[],
  manifestUrl: string,
): HlsMasterPlaylist {
  const variants: VideoVariant[] = [];
  const audioTracks: AudioTrack[] = [];
  const subtitleTracks: SubtitleTrack[] = [];
  let encryption: HlsEncryptionInfo | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (
      line.startsWith("#EXT-X-SESSION-KEY:") ||
      line.startsWith("#EXT-X-KEY:")
    ) {
      const attrs = parseHlsAttributeList(line.slice(line.indexOf(":") + 1));
      const method = (attrs.METHOD ?? "NONE").toUpperCase();
      if (method !== "NONE") {
        encryption = {
          method,
          uri: attrs.URI,
          keyFormat: attrs.KEYFORMAT,
        };
      }
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-MEDIA:".length));
      const type = (attrs.TYPE ?? "").toUpperCase();
      const resolvedUri = attrs.URI
        ? resolveManifestUrl(attrs.URI, manifestUrl)
        : undefined;
      if (type === "AUDIO") {
        audioTracks.push({
          id: `hls-audio-${audioTracks.length}`,
          label:
            attrs.NAME || attrs.LANGUAGE || `Audio ${audioTracks.length + 1}`,
          language: attrs.LANGUAGE,
          url: resolvedUri ?? undefined,
          groupId: attrs["GROUP-ID"],
          channels: attrs.CHANNELS
            ? Number.parseInt(attrs.CHANNELS, 10) || undefined
            : undefined,
          isDefault: attrs.DEFAULT === "YES",
          isAutoSelect: attrs.AUTOSELECT === "YES",
        });
      } else if (type === "SUBTITLES" && resolvedUri) {
        subtitleTracks.push({
          id: `hls-sub-${subtitleTracks.length}`,
          label:
            attrs.NAME ||
            attrs.LANGUAGE ||
            `Subtitle ${subtitleTracks.length + 1}`,
          language: attrs.LANGUAGE,
          url: resolvedUri,
          format: inferSubtitleFormat(resolvedUri),
          groupId: attrs["GROUP-ID"],
          isDefault: attrs.DEFAULT === "YES",
        });
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseHlsAttributeList(
        line.slice("#EXT-X-STREAM-INF:".length),
      );
      // Find next non-comment URI line
      let nextIndex = i + 1;
      while (nextIndex < lines.length && lines[nextIndex]?.startsWith("#")) {
        nextIndex++;
      }
      const uriLine = lines[nextIndex];
      if (!uriLine) continue;
      i = nextIndex;
      const resolvedUrl = resolveManifestUrl(uriLine, manifestUrl);
      if (!resolvedUrl) continue;

      let width: number | undefined;
      let height: number | undefined;
      if (attrs.RESOLUTION) {
        const [w, h] = attrs.RESOLUTION.split("x").map((v) =>
          Number.parseInt(v, 10),
        );
        if (w && h && w > 0 && h > 0) {
          width = w;
          height = h;
        }
      }
      const bandwidth = attrs.BANDWIDTH
        ? Number.parseInt(attrs.BANDWIDTH, 10) || undefined
        : undefined;
      const frameRate = attrs["FRAME-RATE"]
        ? Number.parseFloat(attrs["FRAME-RATE"]) || undefined
        : undefined;
      const { videoCodec, audioCodec } = splitCodecs(attrs.CODECS);
      const container: VideoContainerFormat = "hls";

      variants.push({
        id: `hls-variant-${variants.length}`,
        label: formatResolutionLabel(width, height, bandwidth),
        url: resolvedUrl,
        container,
        width,
        height,
        frameRate,
        bandwidth,
        videoCodec,
        audioCodec,
        audioGroupId: attrs.AUDIO,
        subtitleGroupId: attrs.SUBTITLES,
        isAudioOnly: !width && !height && !videoCodec && Boolean(audioCodec),
      });
    }
  }

  // Sort highest resolution / bandwidth first
  variants.sort((a, b) => {
    const heightDiff = (b.height ?? 0) - (a.height ?? 0);
    if (heightDiff !== 0) return heightDiff;
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  });

  return {
    kind: "master",
    url: manifestUrl,
    variants,
    audioTracks,
    subtitleTracks,
    ...(encryption ? { encryption } : {}),
  };
}

function parseMediaPlaylist(
  lines: string[],
  manifestUrl: string,
  maxSegments: number,
): HlsMediaPlaylist {
  let targetDuration = 0;
  let mediaSequence = 0;
  let playlistType: "VOD" | "EVENT" | undefined;
  let hasEndList = false;
  let encryption: HlsEncryptionInfo | undefined;
  let currentEncrypted = false;
  let currentInitUrl: string | undefined;
  let currentInitRange: ByteRange | undefined;
  let pendingDuration: number | undefined;
  let pendingTitle: string | undefined;
  let pendingByteRange: ByteRange | undefined;
  let pendingDiscontinuity = false;
  let lastByteRangeEnd = -1;
  let totalDuration = 0;
  let sequence = 0;
  let sequenceInitialized = false;
  const segments: MediaSegmentRef[] = [];

  for (const line of lines) {
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const val = Number.parseFloat(
        line.slice("#EXT-X-TARGETDURATION:".length),
      );
      if (Number.isFinite(val) && val > 0) targetDuration = val;
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const val = Number.parseInt(
        line.slice("#EXT-X-MEDIA-SEQUENCE:".length),
        10,
      );
      if (Number.isSafeInteger(val) && val >= 0) {
        mediaSequence = val;
        if (!sequenceInitialized) {
          sequence = val;
          sequenceInitialized = true;
        }
      }
      continue;
    }
    if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      const val = line
        .slice("#EXT-X-PLAYLIST-TYPE:".length)
        .trim()
        .toUpperCase();
      if (val === "VOD" || val === "EVENT") playlistType = val;
      continue;
    }
    if (line === "#EXT-X-ENDLIST") {
      hasEndList = true;
      continue;
    }
    if (line === "#EXT-X-DISCONTINUITY") {
      pendingDiscontinuity = true;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-KEY:".length));
      const method = (attrs.METHOD ?? "NONE").toUpperCase();
      if (method === "NONE") {
        currentEncrypted = false;
      } else {
        currentEncrypted = true;
        encryption = {
          method,
          uri: attrs.URI,
          keyFormat: attrs.KEYFORMAT,
        };
      }
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) {
        currentInitUrl =
          resolveManifestUrl(attrs.URI, manifestUrl) ?? undefined;
        currentInitRange = attrs.BYTERANGE
          ? parseByteRange(attrs.BYTERANGE, -1)
          : undefined;
      }
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = parseByteRange(
        line.slice("#EXT-X-BYTERANGE:".length),
        lastByteRangeEnd,
      );
      if (pendingByteRange) lastByteRangeEnd = pendingByteRange.end;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const body = line.slice("#EXTINF:".length);
      const comma = body.indexOf(",");
      const durationStr = comma >= 0 ? body.slice(0, comma) : body;
      const titleStr = comma >= 0 ? body.slice(comma + 1).trim() : "";
      const dur = Number.parseFloat(durationStr);
      pendingDuration = Number.isFinite(dur) && dur >= 0 ? dur : 0;
      pendingTitle = titleStr || undefined;
      continue;
    }
    if (line.startsWith("#")) continue;

    // Segment URI line
    if (segments.length >= maxSegments) {
      throw new Error("manifest_segment_limit_exceeded");
    }
    const resolvedUrl = resolveManifestUrl(line, manifestUrl);
    if (!resolvedUrl) {
      pendingDuration = undefined;
      pendingByteRange = undefined;
      pendingTitle = undefined;
      pendingDiscontinuity = false;
      continue;
    }
    const duration = pendingDuration ?? targetDuration;
    const startTime = totalDuration;
    totalDuration += duration;
    segments.push({
      index: segments.length,
      url: resolvedUrl,
      duration,
      sequenceNumber: sequence++,
      ...(pendingByteRange ? { byteRange: pendingByteRange } : {}),
      ...(currentInitUrl ? { initSegmentUrl: currentInitUrl } : {}),
      ...(currentInitRange ? { initSegmentByteRange: currentInitRange } : {}),
      ...(pendingDiscontinuity ? { discontinuity: true } : {}),
      startTime,
      endTime: totalDuration,
      ...(pendingTitle ? { title: pendingTitle } : {}),
      ...(currentEncrypted ? { isEncrypted: true } : {}),
    });
    pendingDuration = undefined;
    pendingByteRange = undefined;
    pendingTitle = undefined;
    pendingDiscontinuity = false;
  }

  const firstSeg = segments[0];
  const segmentFormat = firstSeg
    ? inferSegmentContainer(firstSeg.url, Boolean(firstSeg.initSegmentUrl))
    : "unknown";
  const isLive = !hasEndList && playlistType !== "VOD";

  return {
    kind: "media",
    url: manifestUrl,
    targetDuration,
    mediaSequence,
    ...(playlistType ? { playlistType } : {}),
    isLive,
    hasEndList,
    totalDuration,
    segmentFormat,
    segments,
    ...(encryption ? { encryption } : {}),
  };
}
