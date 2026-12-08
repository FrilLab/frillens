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

export interface HlsTagDiagnostics {
  harmlessUnknownTags: string[];
  unsupportedFeatures: string[];
  protectionDependentTags: string[];
}

export interface HlsMasterPlaylist {
  kind: "master";
  url: string;
  variants: VideoVariant[];
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  encryption?: HlsEncryptionInfo;
  tagDiagnostics: HlsTagDiagnostics;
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
  /** Advisory container inferred from EXT-X-MAP or known suffix; stays "unknown" otherwise until bytes are validated. */
  segmentFormat: "ts" | "fmp4" | "unknown";
  hasInitSegment: boolean;
  /** True when segments switch between distinct EXT-X-MAP declarations or mix init/no-init segments. */
  hasInitSegmentChanges: boolean;
  segments: MediaSegmentRef[];
  encryption?: HlsEncryptionInfo;
  tagDiagnostics: HlsTagDiagnostics;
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

const STANDARD_HLS_TAGS = new Set([
  "#EXTM3U",
  "#EXT-X-VERSION",
  "#EXTINF",
  "#EXT-X-BYTERANGE",
  "#EXT-X-DISCONTINUITY",
  "#EXT-X-KEY",
  "#EXT-X-MAP",
  "#EXT-X-PROGRAM-DATE-TIME",
  "#EXT-X-DATERANGE",
  "#EXT-X-GAP",
  "#EXT-X-BITRATE",
  "#EXT-X-PART",
  "#EXT-X-TARGETDURATION",
  "#EXT-X-MEDIA-SEQUENCE",
  "#EXT-X-DISCONTINUITY-SEQUENCE",
  "#EXT-X-ENDLIST",
  "#EXT-X-PLAYLIST-TYPE",
  "#EXT-X-I-FRAMES-ONLY",
  "#EXT-X-PART-INF",
  "#EXT-X-SERVER-CONTROL",
  "#EXT-X-PRELOAD-HINT",
  "#EXT-X-RENDITION-REPORT",
  "#EXT-X-SKIP",
  "#EXT-X-MEDIA",
  "#EXT-X-STREAM-INF",
  "#EXT-X-I-FRAME-STREAM-INF",
  "#EXT-X-SESSION-DATA",
  "#EXT-X-SESSION-KEY",
  "#EXT-X-CONTENT-STEERING",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  "#EXT-X-START",
  "#EXT-X-DEFINE",
  "#EXT-X-ALLOW-CACHE",
]);

const PROTECTION_DEPENDENT_TAG_RE =
  /^#EXT-(?:X-)?[A-Z0-9_-]*(?:DRM|KEY|CRYPT|CIPHER|ENCRYPT|DECRYPT|LICENSE|PROTECTION|SCRAMBLE|WIDEVINE|PLAYREADY|FAIRPLAY|CLEARK|TOKEN|AUTH|SIGN|ACCESS-CONTROL|SESSION-TOKEN)/i;

const PROTECTION_ATTR_RE =
  /(?:drm|widevine|playready|fairplay|cipher|decrypt|encrypt|license|key-?server|scramble|auth-?token|access-?token)/i;

function extractTagName(line: string): string {
  const colon = line.indexOf(":");
  return (colon >= 0 ? line.slice(0, colon) : line).trim().toUpperCase();
}

function classifyPlaylistTag(
  line: string,
  diagnostics: HlsTagDiagnostics,
): void {
  if (!line.startsWith("#EXT")) return;
  const tagName = extractTagName(line);

  if (tagName === "#EXT-X-I-FRAMES-ONLY" || tagName === "#EXT-X-SKIP") {
    if (!diagnostics.unsupportedFeatures.includes(tagName)) {
      diagnostics.unsupportedFeatures.push(tagName);
    }
    return;
  }

  if (tagName === "#EXT-X-SESSION-DATA") {
    const attrs = parseHlsAttributeList(line.slice(line.indexOf(":") + 1));
    const dataId = attrs["DATA-ID"] ?? "";
    if (PROTECTION_ATTR_RE.test(dataId)) {
      if (!diagnostics.protectionDependentTags.includes(tagName)) {
        diagnostics.protectionDependentTags.push(tagName);
      }
    }
    return;
  }

  if (STANDARD_HLS_TAGS.has(tagName)) return;

  const colon = line.indexOf(":");
  const payload = colon >= 0 ? line.slice(colon + 1) : "";
  if (
    PROTECTION_DEPENDENT_TAG_RE.test(tagName) ||
    PROTECTION_ATTR_RE.test(payload)
  ) {
    if (
      diagnostics.protectionDependentTags.length < 16 &&
      !diagnostics.protectionDependentTags.includes(tagName)
    ) {
      diagnostics.protectionDependentTags.push(tagName);
    }
    return;
  }

  // RFC 8216 Section 6.3.1: unrecognized optional extension tags are recorded
  // as harmless metadata and ignored without failing standard playlists.
  if (
    diagnostics.harmlessUnknownTags.length < 16 &&
    !diagnostics.harmlessUnknownTags.includes(tagName)
  ) {
    diagnostics.harmlessUnknownTags.push(tagName);
  }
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
  // Never assume MPEG-TS when neither EXT-X-MAP nor a recognized extension is present.
  return "unknown";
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

function scanAllPlaylistTags(lines: readonly string[]): {
  tagDiagnostics: HlsTagDiagnostics;
  encryption?: HlsEncryptionInfo;
} {
  const tagDiagnostics: HlsTagDiagnostics = {
    harmlessUnknownTags: [],
    unsupportedFeatures: [],
    protectionDependentTags: [],
  };
  let encryption: HlsEncryptionInfo | undefined;

  for (const line of lines) {
    if (line.startsWith("#EXT")) {
      classifyPlaylistTag(line, tagDiagnostics);
    }
    if (
      line.startsWith("#EXT-X-SESSION-KEY:") ||
      line.startsWith("#EXT-X-KEY:")
    ) {
      const attrs = parseHlsAttributeList(line.slice(line.indexOf(":") + 1));
      const method = (attrs.METHOD ?? "UNKNOWN").toUpperCase();
      if (method !== "NONE") {
        encryption = {
          method,
          uri: attrs.URI,
          keyFormat: attrs.KEYFORMAT,
        };
      }
    }
  }

  return {
    tagDiagnostics,
    ...(encryption ? { encryption } : {}),
  };
}

function parseMasterPlaylist(
  lines: string[],
  manifestUrl: string,
): HlsMasterPlaylist {
  const variants: VideoVariant[] = [];
  const audioTracks: AudioTrack[] = [];
  const subtitleTracks: SubtitleTrack[] = [];

  // Pass 1: inspect every manifest tag and encryption declaration independently
  // of URI lookahead so skipped or interleaved lines can never bypass validation.
  const { tagDiagnostics, encryption } = scanAllPlaylistTags(lines);

  // Pass 2: parse all #EXT-X-MEDIA declarations independently so they cannot be
  // skipped by #EXT-X-STREAM-INF lookahead.
  for (const line of lines) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const attrs = parseHlsAttributeList(line.slice("#EXT-X-MEDIA:".length));
    const type = (attrs.TYPE ?? "").toUpperCase();
    if (attrs.URI && /\{\$[^}]+\}/.test(attrs.URI)) {
      if (!tagDiagnostics.unsupportedFeatures.includes("EXT-X-DEFINE_URI")) {
        tagDiagnostics.unsupportedFeatures.push("EXT-X-DEFINE_URI");
      }
    }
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
  }

  // Pass 3: parse #EXT-X-STREAM-INF variant entries without skipping past
  // another #EXT-X-STREAM-INF declaration or stealing its URI.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseHlsAttributeList(
      line.slice("#EXT-X-STREAM-INF:".length),
    );
    let nextIndex = i + 1;
    let malformedMissingUri = false;
    while (nextIndex < lines.length && lines[nextIndex]?.startsWith("#")) {
      const candidate = lines[nextIndex] ?? "";
      if (
        candidate.startsWith("#EXT-X-STREAM-INF:") ||
        candidate.startsWith("#EXT-X-I-FRAME-STREAM-INF:")
      ) {
        malformedMissingUri = true;
        break;
      }
      nextIndex++;
    }
    const uriLine = malformedMissingUri ? undefined : lines[nextIndex];
    if (!uriLine) {
      if (
        !tagDiagnostics.unsupportedFeatures.includes(
          "MALFORMED_STREAM_INF_MISSING_URI",
        )
      ) {
        tagDiagnostics.unsupportedFeatures.push(
          "MALFORMED_STREAM_INF_MISSING_URI",
        );
      }
      continue;
    }
    i = nextIndex;
    if (/\{\$[^}]+\}/.test(uriLine)) {
      if (!tagDiagnostics.unsupportedFeatures.includes("EXT-X-DEFINE_URI")) {
        tagDiagnostics.unsupportedFeatures.push("EXT-X-DEFINE_URI");
      }
      continue;
    }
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
    tagDiagnostics,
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
  // Pass 1: inspect every manifest tag and encryption declaration independently.
  const scanned = scanAllPlaylistTags(lines);
  let encryption: HlsEncryptionInfo | undefined = scanned.encryption;
  const tagDiagnostics = scanned.tagDiagnostics;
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
      const method = (attrs.METHOD ?? "UNKNOWN").toUpperCase();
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
        if (/\{\$[^}]+\}/.test(attrs.URI)) {
          if (
            !tagDiagnostics.unsupportedFeatures.includes("EXT-X-DEFINE_URI")
          ) {
            tagDiagnostics.unsupportedFeatures.push("EXT-X-DEFINE_URI");
          }
          continue;
        }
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
    if (/\{\$[^}]+\}/.test(line)) {
      if (!tagDiagnostics.unsupportedFeatures.includes("EXT-X-DEFINE_URI")) {
        tagDiagnostics.unsupportedFeatures.push("EXT-X-DEFINE_URI");
      }
      pendingDuration = undefined;
      pendingByteRange = undefined;
      pendingTitle = undefined;
      pendingDiscontinuity = false;
      continue;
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
  const hasInitSegment = segments.some((seg) => Boolean(seg.initSegmentUrl));
  const distinctInitKeys = new Set(
    segments.map((seg) =>
      seg.initSegmentUrl
        ? `${seg.initSegmentUrl}|${seg.initSegmentByteRange?.start ?? ""}:${seg.initSegmentByteRange?.end ?? ""}`
        : "none",
    ),
  );
  const hasInitSegmentChanges = distinctInitKeys.size > 1;
  const segmentFormat = firstSeg
    ? inferSegmentContainer(firstSeg.url, hasInitSegment)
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
    hasInitSegment,
    hasInitSegmentChanges,
    segments,
    ...(encryption ? { encryption } : {}),
    tagDiagnostics,
  };
}
