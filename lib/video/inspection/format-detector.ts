import type {
  MediaCapabilities,
  ProtectionStatus,
  VideoContainerFormat,
  VideoProtocol,
} from "../../../types/video";
import { isProtectionBlocked } from "../security/media-policy";

export interface FormatDetectionInput {
  url?: string | undefined;
  contentType?: string | undefined;
  contentDisposition?: string | undefined;
  headerBytes?: Uint8Array | undefined;
  headerText?: string | undefined;
}

export interface FormatDetectionResult {
  container: VideoContainerFormat;
  protocol: VideoProtocol;
  category: "video" | "audio";
  mimeType?: string;
  confidence: "confirmed" | "inferred";
  isSegment?: boolean;
  isInitSegment?: boolean;
}

const MIME_TO_FORMAT: Record<
  string,
  {
    container: VideoContainerFormat;
    protocol: VideoProtocol;
    category: "video" | "audio";
  }
> = {
  "video/mp4": { container: "mp4", protocol: "progressive", category: "video" },
  "video/webm": {
    container: "webm",
    protocol: "progressive",
    category: "video",
  },
  "video/quicktime": {
    container: "mov",
    protocol: "progressive",
    category: "video",
  },
  "video/x-matroska": {
    container: "mkv",
    protocol: "progressive",
    category: "video",
  },
  "video/x-msvideo": {
    container: "avi",
    protocol: "progressive",
    category: "video",
  },
  "video/x-m4v": {
    container: "m4v",
    protocol: "progressive",
    category: "video",
  },
  "video/mpeg": {
    container: "mpeg",
    protocol: "progressive",
    category: "video",
  },
  "video/mp2t": { container: "ts", protocol: "progressive", category: "video" },
  "video/ogg": { container: "ogv", protocol: "progressive", category: "video" },
  "video/3gpp": {
    container: "3gp",
    protocol: "progressive",
    category: "video",
  },
  "video/iso.segment": {
    container: "fmp4",
    protocol: "progressive",
    category: "video",
  },
  "audio/mpeg": {
    container: "mp3",
    protocol: "progressive",
    category: "audio",
  },
  "audio/mp3": { container: "mp3", protocol: "progressive", category: "audio" },
  "audio/aac": { container: "aac", protocol: "progressive", category: "audio" },
  "audio/mp4": { container: "m4a", protocol: "progressive", category: "audio" },
  "audio/x-m4a": {
    container: "m4a",
    protocol: "progressive",
    category: "audio",
  },
  "audio/wav": { container: "wav", protocol: "progressive", category: "audio" },
  "audio/x-wav": {
    container: "wav",
    protocol: "progressive",
    category: "audio",
  },
  "audio/wave": {
    container: "wav",
    protocol: "progressive",
    category: "audio",
  },
  "audio/flac": {
    container: "flac",
    protocol: "progressive",
    category: "audio",
  },
  "audio/x-flac": {
    container: "flac",
    protocol: "progressive",
    category: "audio",
  },
  "audio/ogg": { container: "ogg", protocol: "progressive", category: "audio" },
  "audio/opus": {
    container: "opus",
    protocol: "progressive",
    category: "audio",
  },
  "audio/webm": {
    container: "webm_audio",
    protocol: "progressive",
    category: "audio",
  },
  "application/vnd.apple.mpegurl": {
    container: "hls",
    protocol: "hls",
    category: "video",
  },
  "application/x-mpegurl": {
    container: "hls",
    protocol: "hls",
    category: "video",
  },
  "audio/mpegurl": { container: "hls", protocol: "hls", category: "video" },
  "audio/x-mpegurl": { container: "hls", protocol: "hls", category: "video" },
  "application/dash+xml": {
    container: "dash",
    protocol: "dash",
    category: "video",
  },
};

const EXT_TO_FORMAT: Record<
  string,
  {
    container: VideoContainerFormat;
    protocol: VideoProtocol;
    category: "video" | "audio";
  }
> = {
  mp4: { container: "mp4", protocol: "progressive", category: "video" },
  m4s: { container: "fmp4", protocol: "progressive", category: "video" },
  cmfv: { container: "cmaf", protocol: "progressive", category: "video" },
  cmfa: { container: "cmaf", protocol: "progressive", category: "audio" },
  webm: { container: "webm", protocol: "progressive", category: "video" },
  mov: { container: "mov", protocol: "progressive", category: "video" },
  mkv: { container: "mkv", protocol: "progressive", category: "video" },
  avi: { container: "avi", protocol: "progressive", category: "video" },
  m4v: { container: "m4v", protocol: "progressive", category: "video" },
  mpeg: { container: "mpeg", protocol: "progressive", category: "video" },
  mpg: { container: "mpeg", protocol: "progressive", category: "video" },
  ts: { container: "ts", protocol: "progressive", category: "video" },
  m2ts: { container: "m2ts", protocol: "progressive", category: "video" },
  ogv: { container: "ogv", protocol: "progressive", category: "video" },
  "3gp": { container: "3gp", protocol: "progressive", category: "video" },
  mp3: { container: "mp3", protocol: "progressive", category: "audio" },
  aac: { container: "aac", protocol: "progressive", category: "audio" },
  m4a: { container: "m4a", protocol: "progressive", category: "audio" },
  wav: { container: "wav", protocol: "progressive", category: "audio" },
  flac: { container: "flac", protocol: "progressive", category: "audio" },
  ogg: { container: "ogg", protocol: "progressive", category: "audio" },
  opus: { container: "opus", protocol: "progressive", category: "audio" },
  m3u8: { container: "hls", protocol: "hls", category: "video" },
  mpd: { container: "dash", protocol: "dash", category: "video" },
};

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  if (start + len > bytes.length) return "";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[start + i] ?? 0);
  }
  return out;
}

/**
 * Inspects leading bytes to identify container/manifest format without relying on URL extensions.
 */
export function detectFormatFromBytes(
  bytes: Uint8Array,
): FormatDetectionResult | null {
  if (bytes.length < 4) return null;

  // Text manifests: HLS (#EXTM3U) or DASH (<MPD)
  const textSample = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.length, 512)))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (textSample.startsWith("#EXTM3U")) {
    return {
      container: "hls",
      protocol: "hls",
      category: "video",
      mimeType: "application/vnd.apple.mpegurl",
      confidence: "confirmed",
    };
  }
  if (/^(?:<\?xml[\s\S]{0,200})?<MPD\b/i.test(textSample)) {
    return {
      container: "dash",
      protocol: "dash",
      category: "video",
      mimeType: "application/dash+xml",
      confidence: "confirmed",
    };
  }

  // ISO BMFF: ftyp / styp / moof / sidx
  const boxType = readAscii(bytes, 4, 4);
  if (boxType === "styp" || boxType === "moof" || boxType === "sidx") {
    return {
      container: "fmp4",
      protocol: "progressive",
      category: "video",
      mimeType: "video/iso.segment",
      confidence: "confirmed",
      isSegment: true,
    };
  }
  if (boxType === "ftyp" && bytes.length >= 12) {
    const brand = readAscii(bytes, 8, 4);
    if (brand === "qt  ") {
      return {
        container: "mov",
        protocol: "progressive",
        category: "video",
        mimeType: "video/quicktime",
        confidence: "confirmed",
      };
    }
    if (brand === "M4A ") {
      return {
        container: "m4a",
        protocol: "progressive",
        category: "audio",
        mimeType: "audio/mp4",
        confidence: "confirmed",
      };
    }
    if (brand === "M4V ") {
      return {
        container: "m4v",
        protocol: "progressive",
        category: "video",
        mimeType: "video/x-m4v",
        confidence: "confirmed",
      };
    }
    if (brand.startsWith("3gp")) {
      return {
        container: "3gp",
        protocol: "progressive",
        category: "video",
        mimeType: "video/3gpp",
        confidence: "confirmed",
      };
    }
    const isDashOrCmaf =
      brand === "dash" ||
      brand === "cmfc" ||
      brand === "msdh" ||
      brand === "iso5" ||
      brand === "iso6";
    // Check if moov contains mvex (init segment)
    const sampleLatin = new TextDecoder("latin1").decode(
      bytes.subarray(0, Math.min(bytes.length, 4096)),
    );
    const hasMvex = sampleLatin.includes("mvex");
    const hasMdat = sampleLatin.includes("mdat");
    if (hasMvex && !hasMdat) {
      return {
        container: "fmp4",
        protocol: "progressive",
        category: "video",
        mimeType: "video/mp4",
        confidence: "confirmed",
        isInitSegment: true,
      };
    }
    return {
      container: isDashOrCmaf ? "fmp4" : "mp4",
      protocol: "progressive",
      category: "video",
      mimeType: "video/mp4",
      confidence: "confirmed",
    };
  }

  // EBML (WebM / MKV)
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    const headerAscii = new TextDecoder("latin1").decode(
      bytes.subarray(0, Math.min(bytes.length, 64)),
    );
    if (headerAscii.includes("webm")) {
      return {
        container: "webm",
        protocol: "progressive",
        category: "video",
        mimeType: "video/webm",
        confidence: "confirmed",
      };
    }
    return {
      container: "mkv",
      protocol: "progressive",
      category: "video",
      mimeType: "video/x-matroska",
      confidence: "confirmed",
    };
  }

  // RIFF (AVI / WAV)
  if (readAscii(bytes, 0, 4) === "RIFF" && bytes.length >= 12) {
    const form = readAscii(bytes, 8, 4);
    if (form === "AVI ") {
      return {
        container: "avi",
        protocol: "progressive",
        category: "video",
        mimeType: "video/x-msvideo",
        confidence: "confirmed",
      };
    }
    if (form === "WAVE") {
      return {
        container: "wav",
        protocol: "progressive",
        category: "audio",
        mimeType: "audio/wav",
        confidence: "confirmed",
      };
    }
  }

  // Ogg (OGV / OGG / Opus)
  if (readAscii(bytes, 0, 4) === "OggS") {
    const sample = new TextDecoder("latin1").decode(
      bytes.subarray(0, Math.min(bytes.length, 64)),
    );
    if (sample.includes("theora")) {
      return {
        container: "ogv",
        protocol: "progressive",
        category: "video",
        mimeType: "video/ogg",
        confidence: "confirmed",
      };
    }
    if (sample.includes("OpusHead")) {
      return {
        container: "opus",
        protocol: "progressive",
        category: "audio",
        mimeType: "audio/opus",
        confidence: "confirmed",
      };
    }
    return {
      container: "ogg",
      protocol: "progressive",
      category: "audio",
      mimeType: "audio/ogg",
      confidence: "confirmed",
    };
  }

  // FLAC
  if (readAscii(bytes, 0, 4) === "fLaC") {
    return {
      container: "flac",
      protocol: "progressive",
      category: "audio",
      mimeType: "audio/flac",
      confidence: "confirmed",
    };
  }

  // MPEG-TS (0x47 sync byte every 188 bytes)
  if (
    bytes[0] === 0x47 &&
    (bytes.length < 189 || bytes[188] === 0x47) &&
    (bytes.length < 377 || bytes[376] === 0x47)
  ) {
    return {
      container: "ts",
      protocol: "progressive",
      category: "video",
      mimeType: "video/mp2t",
      confidence: "confirmed",
      isSegment: true,
    };
  }

  // M2TS (4-byte timestamp + 0x47 sync byte every 192 bytes)
  if (bytes.length >= 197 && bytes[4] === 0x47 && bytes[196] === 0x47) {
    return {
      container: "m2ts",
      protocol: "progressive",
      category: "video",
      mimeType: "video/mp2t",
      confidence: "confirmed",
    };
  }

  // MP3 (ID3 or MPEG Layer III frame sync)
  if (
    readAscii(bytes, 0, 3) === "ID3" ||
    (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe6) === 0xe2)
  ) {
    return {
      container: "mp3",
      protocol: "progressive",
      category: "audio",
      mimeType: "audio/mpeg",
      confidence: "confirmed",
    };
  }

  // AAC ADTS (0xFFFx sync word)
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0) {
    return {
      container: "aac",
      protocol: "progressive",
      category: "audio",
      mimeType: "audio/aac",
      confidence: "confirmed",
    };
  }

  // MPEG Program Stream (0x000001BA)
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0xba
  ) {
    return {
      container: "mpeg",
      protocol: "progressive",
      category: "video",
      mimeType: "video/mpeg",
      confidence: "confirmed",
    };
  }

  return null;
}

function extractExtensionFromDisposition(disposition?: string): string | null {
  if (!disposition) return null;
  const match = /filename\*?=(?:UTF-8''|"?)([^";\r\n]+)/i.exec(disposition);
  if (!match?.[1]) return null;
  const name = decodeURIComponent(match[1].replace(/"$/, ""));
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : null;
}

function extractExtensionFromUrl(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const segment = parsed.pathname.split("/").pop() ?? "";
    const dot = segment.lastIndexOf(".");
    if (dot < 0) return null;
    return segment.slice(dot + 1).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Multi-signal media format detector:
 * 1. Confirmed binary/text signature
 * 2. Content-Type header
 * 3. Content-Disposition filename extension
 * 4. URL pathname extension (supports extensionless endpoints via signals 1–3)
 */
export function detectVideoFormat(
  input: FormatDetectionInput,
): FormatDetectionResult {
  if (input.headerBytes && input.headerBytes.length >= 4) {
    const fromBytes = detectFormatFromBytes(input.headerBytes);
    if (fromBytes) return fromBytes;
  }

  if (input.headerText) {
    const encoded = new TextEncoder().encode(input.headerText.slice(0, 512));
    const fromText = detectFormatFromBytes(encoded);
    if (fromText) return fromText;
  }

  if (input.contentType) {
    const baseMime =
      input.contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const mapped = MIME_TO_FORMAT[baseMime];
    if (mapped) {
      return {
        ...mapped,
        mimeType: baseMime,
        confidence: "inferred",
      };
    }
  }

  const dispExt = extractExtensionFromDisposition(input.contentDisposition);
  if (dispExt && EXT_TO_FORMAT[dispExt]) {
    return {
      ...EXT_TO_FORMAT[dispExt],
      confidence: "inferred",
    };
  }

  const urlExt = extractExtensionFromUrl(input.url);
  if (urlExt && EXT_TO_FORMAT[urlExt]) {
    return {
      ...EXT_TO_FORMAT[urlExt],
      confidence: "inferred",
    };
  }

  const isBlob = input.url?.startsWith("blob:") ?? false;
  return {
    container: "unknown",
    protocol: isBlob ? "blob" : "unknown",
    category: "video",
    confidence: "inferred",
  };
}

const BROWSER_PLAYABLE_CONTAINERS = new Set<VideoContainerFormat>([
  "mp4",
  "fmp4",
  "webm",
  "mov",
  "ogv",
  "mp3",
  "m4a",
  "wav",
  "flac",
  "ogg",
  "opus",
  "webm_audio",
  "hls",
  "dash",
  "cmaf",
]);

/**
 * Computes independent media capabilities so unsupported browser playback
 * never falsely disables downloading an otherwise permitted media file.
 */
export function computeMediaCapabilities(params: {
  protocol: VideoProtocol;
  container: VideoContainerFormat;
  protectionStatus: ProtectionStatus;
  isLive?: boolean | undefined;
  hasSeparateAudio?: boolean | undefined;
}): MediaCapabilities {
  const blocked = isProtectionBlocked(params.protectionStatus);
  const isStreaming = params.protocol === "hls" || params.protocol === "dash";
  const isProgressive =
    params.protocol === "progressive" || params.protocol === "blob";
  const canPreview =
    !blocked && BROWSER_PLAYABLE_CONTAINERS.has(params.container);

  return {
    canDiscover: true,
    canInspectMetadata: !blocked,
    canPreview,
    canDirectDownload:
      !blocked && isProgressive && params.container !== "unknown",
    canStreamDownload: !blocked && isStreaming && !params.isLive,
    canMux:
      !blocked &&
      (isStreaming ||
        Boolean(params.hasSeparateAudio) ||
        params.container === "ts" ||
        params.container === "fmp4"),
    canExtractAudio: !blocked && (isStreaming || isProgressive),
    canExtractFrames: canPreview,
    canRecordLive: !blocked && isStreaming && Boolean(params.isLive),
    canTranscode: false,
  };
}
