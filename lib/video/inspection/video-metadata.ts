import type { VideoContainerFormat, VideoMetadata } from "../../../types/video";
import { inspectBinaryDetails } from "../../assets/binary-inspection";
import {
  fetchBoundedMediaRange,
  probeProgressiveMedia,
} from "../protocols/progressive/progressive-source";
import type { UrlPolicyOptions } from "../security/media-policy";
import { detectFormatFromBytes } from "./format-detector";

const HEADER_PROBE_BYTES = 128 * 1024;
const TAIL_PROBE_BYTES = 128 * 1024;

export interface Mp4MoovMetadata {
  duration?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  rotation?: number | undefined;
  trackCount: number;
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
  audioChannels?: number | undefined;
  sampleRate?: number | undefined;
  audioLanguages: string[];
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length && offset + i < bytes.length; i++) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

function decodeIsoLanguage(packed: number): string | undefined {
  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  const code = String.fromCharCode(c1, c2, c3);
  return /^[a-z]{3}$/.test(code) && code !== "und" ? code : undefined;
}

/**
 * Lightweight ISO BMFF moov box parser that extracts duration, dimensions,
 * rotation, track count, codecs, audio channels/sample rate, and languages
 * from partial header or tail bytes without requiring the full file.
 */
export function parseMp4MoovMetadata(
  bytes: Uint8Array,
): Mp4MoovMetadata | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let moovStart = -1;
  let moovEnd = -1;

  // Locate moov box either at top-level or inside a tail slice
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const rawSize = view.getUint32(offset);
    const type = readAscii(bytes, offset + 4, 4);
    const headerSize = rawSize === 1 ? 16 : 8;
    const size =
      rawSize === 1 && offset + 16 <= bytes.length
        ? Number(view.getBigUint64(offset + 8))
        : rawSize === 0
          ? bytes.length - offset
          : rawSize;
    if (
      type === "moov" &&
      size >= headerSize &&
      offset + size <= bytes.length
    ) {
      moovStart = offset + headerSize;
      moovEnd = offset + size;
      break;
    }
    if (
      !Number.isSafeInteger(size) ||
      size < headerSize ||
      offset + size > bytes.length
    ) {
      break;
    }
    offset += size;
  }

  // Fallback scan for "moov" signature in tail chunks where box alignment started earlier
  if (moovStart < 0) {
    for (let i = 4; i + 4 <= bytes.length; i++) {
      if (
        bytes[i] === 0x6d &&
        bytes[i + 1] === 0x6f &&
        bytes[i + 2] === 0x6f &&
        bytes[i + 3] === 0x76
      ) {
        const size = view.getUint32(i - 4);
        if (size >= 16 && i - 4 + size <= bytes.length) {
          moovStart = i + 4;
          moovEnd = i - 4 + size;
          break;
        }
      }
    }
  }

  if (moovStart < 0) return null;

  let duration: number | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let rotation: number | undefined;
  let trackCount = 0;
  let videoCodec: string | undefined;
  let audioCodec: string | undefined;
  let audioChannels: number | undefined;
  let sampleRate: number | undefined;
  const audioLanguages = new Set<string>();

  function walk(start: number, end: number, depth: number) {
    if (depth > 8) return;
    let pos = start;
    while (pos + 8 <= end) {
      const rawSize = view.getUint32(pos);
      const type = readAscii(bytes, pos + 4, 4);
      const headerSize = rawSize === 1 ? 16 : 8;
      const size =
        rawSize === 1 && pos + 16 <= end
          ? Number(view.getBigUint64(pos + 8))
          : rawSize === 0
            ? end - pos
            : rawSize;
      if (
        !Number.isSafeInteger(size) ||
        size < headerSize ||
        pos + size > end
      ) {
        break;
      }
      const bodyStart = pos + headerSize;
      const bodyEnd = pos + size;

      if (type === "mvhd" && bodyStart + 20 <= bodyEnd) {
        const version = bytes[bodyStart] ?? 0;
        if (version === 1 && bodyStart + 32 <= bodyEnd) {
          const timescale = view.getUint32(bodyStart + 20);
          const dur = Number(view.getBigUint64(bodyStart + 24));
          if (timescale > 0 && dur > 0) duration = dur / timescale;
        } else if (version === 0 && bodyStart + 20 <= bodyEnd) {
          const timescale = view.getUint32(bodyStart + 12);
          const dur = view.getUint32(bodyStart + 16);
          if (timescale > 0 && dur > 0) duration = dur / timescale;
        }
      } else if (type === "trak") {
        trackCount++;
        walk(bodyStart, bodyEnd, depth + 1);
      } else if (type === "tkhd" && bodyStart + 84 <= bodyEnd) {
        const version = bytes[bodyStart] ?? 0;
        const matrixOffset = version === 1 ? bodyStart + 52 : bodyStart + 40;
        const dimsOffset = version === 1 ? bodyStart + 88 : bodyStart + 76;
        if (matrixOffset + 16 <= bodyEnd) {
          const a = view.getInt32(matrixOffset) / 65536;
          const b = view.getInt32(matrixOffset + 4) / 65536;
          if (Math.abs(a) < 0.01 && Math.abs(b - 1) < 0.01) rotation = 90;
          else if (Math.abs(a + 1) < 0.01 && Math.abs(b) < 0.01) rotation = 180;
          else if (Math.abs(a) < 0.01 && Math.abs(b + 1) < 0.01) rotation = 270;
        }
        if (dimsOffset + 8 <= bodyEnd) {
          const w = Math.round(view.getUint32(dimsOffset) / 65536);
          const h = Math.round(view.getUint32(dimsOffset + 4) / 65536);
          if (w > 0 && h > 0 && (!width || !height)) {
            width = w;
            height = h;
          }
        }
      } else if (type === "mdhd" && bodyStart + 22 <= bodyEnd) {
        const version = bytes[bodyStart] ?? 0;
        const langOffset = version === 1 ? bodyStart + 32 : bodyStart + 20;
        if (langOffset + 2 <= bodyEnd) {
          const lang = decodeIsoLanguage(view.getUint16(langOffset));
          if (lang) audioLanguages.add(lang);
        }
      } else if (type === "stsd" && bodyStart + 16 <= bodyEnd) {
        const entryStart = bodyStart + 8;
        if (entryStart + 8 <= bodyEnd) {
          const codec = readAscii(bytes, entryStart + 4, 4).trim();
          if (
            /^(?:avc1|avc3|hev1|hvc1|vp09|av01|mp4v)$/.test(codec) &&
            !videoCodec
          ) {
            videoCodec = codec;
          } else if (
            /^(?:mp4a|Opus|ac-3|ec-3|fLaC|alac)$/.test(codec) &&
            !audioCodec
          ) {
            audioCodec = codec;
            if (entryStart + 32 <= bodyEnd) {
              const ch = view.getUint16(entryStart + 24);
              const sr = view.getUint32(entryStart + 28) >>> 16;
              if (ch > 0 && ch <= 16) audioChannels = ch;
              if (sr >= 8000 && sr <= 192000) sampleRate = sr;
            }
          }
        }
      } else if (
        type === "mdia" ||
        type === "minf" ||
        type === "stbl" ||
        type === "mvex"
      ) {
        walk(bodyStart, bodyEnd, depth + 1);
      }
      pos = bodyEnd;
    }
  }

  walk(moovStart, moovEnd, 0);

  return {
    duration,
    width,
    height,
    rotation,
    trackCount,
    videoCodec,
    audioCodec,
    audioChannels,
    sampleRate,
    audioLanguages: [...audioLanguages],
  };
}

export function computeAspectRatio(
  width?: number,
  height?: number,
): string | undefined {
  if (!width || !height || width <= 0 || height <= 0) return undefined;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(Math.round(width), Math.round(height));
  return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
}

/**
 * Inspects progressive remote media metadata using bounded HEAD + Range probes
 * (header + tail for end-of-file moov), never downloading the entire file.
 */
export async function inspectProgressiveVideoMetadata(
  url: string,
  signal?: AbortSignal,
  options: UrlPolicyOptions = {},
): Promise<VideoMetadata> {
  const metadata: VideoMetadata = { validationScope: "none" };

  try {
    const probe = await probeProgressiveMedia(url, signal, options);
    if (probe.contentType) metadata.mimeType = probe.contentType;
    if (probe.contentLength !== undefined) {
      metadata.fileSize = probe.contentLength;
      metadata.estimatedOutputSize = probe.contentLength;
    }

    const head = await fetchBoundedMediaRange(
      probe.finalUrl,
      { start: 0, end: HEADER_PROBE_BYTES - 1 },
      HEADER_PROBE_BYTES,
      signal,
      options,
    );

    if (head.totalLength !== undefined && metadata.fileSize === undefined) {
      metadata.fileSize = head.totalLength;
      metadata.estimatedOutputSize = head.totalLength;
    }

    const detected = detectFormatFromBytes(head.bytes);
    if (detected) {
      metadata.container = detected.container;
      if (!metadata.mimeType && detected.mimeType) {
        metadata.mimeType = detected.mimeType;
      }
      metadata.validationScope = "partial";
    }

    let moov = parseMp4MoovMetadata(head.bytes);
    // If moov is at the end of the file and server supports Range requests, probe tail
    if (
      !moov &&
      !head.serverIgnoredRange &&
      metadata.fileSize &&
      metadata.fileSize > HEADER_PROBE_BYTES
    ) {
      const tailStart = Math.max(0, metadata.fileSize - TAIL_PROBE_BYTES);
      const tail = await fetchBoundedMediaRange(
        probe.finalUrl,
        { start: tailStart, end: metadata.fileSize - 1 },
        TAIL_PROBE_BYTES,
        signal,
        options,
      );
      moov = parseMp4MoovMetadata(tail.bytes);
    }

    if (moov) {
      if (moov.duration !== undefined) metadata.duration = moov.duration;
      if (moov.width !== undefined) metadata.width = moov.width;
      if (moov.height !== undefined) metadata.height = moov.height;
      if (moov.width && moov.height) {
        metadata.aspectRatio = computeAspectRatio(moov.width, moov.height);
      }
      if (moov.rotation !== undefined) metadata.rotation = moov.rotation;
      if (moov.trackCount > 0) metadata.trackCount = moov.trackCount;
      if (moov.videoCodec) metadata.videoCodec = moov.videoCodec;
      if (moov.audioCodec) metadata.audioCodec = moov.audioCodec;
      if (moov.audioChannels) metadata.audioChannels = moov.audioChannels;
      if (moov.sampleRate) metadata.sampleRate = moov.sampleRate;
      if (moov.audioLanguages.length) {
        metadata.audioLanguages = moov.audioLanguages;
      }
    }
  } catch {
    // Metadata inspection failure must not mark valid media as unsafe.
  }

  return metadata;
}

/**
 * Enriches metadata for a local/downloaded Blob using FrilLens's existing
 * file-type + mediainfo.js integration.
 */
export async function inspectBlobVideoMetadata(
  blob: Blob,
  signal?: AbortSignal,
): Promise<VideoMetadata> {
  const details = await inspectBinaryDetails(blob, signal);
  const metadata: VideoMetadata = {
    fileSize: blob.size,
    estimatedOutputSize: blob.size,
    mimeType: blob.type || undefined,
    validationScope: "container",
  };
  if (details.container) {
    metadata.container =
      details.container.toLowerCase() as VideoContainerFormat;
  }
  if (details.videoCodec) metadata.videoCodec = details.videoCodec;
  if (details.audioCodec) metadata.audioCodec = details.audioCodec;
  if (details.frameRate) {
    const fps = Number.parseFloat(details.frameRate);
    if (Number.isFinite(fps) && fps > 0) metadata.frameRate = fps;
  }
  if (details.bitrate) {
    const br = Number.parseInt(details.bitrate, 10);
    if (Number.isSafeInteger(br) && br > 0) metadata.videoBitrate = br;
  }
  if (details.sampleRate) {
    const sr = Number.parseInt(details.sampleRate, 10);
    if (Number.isSafeInteger(sr) && sr > 0) metadata.sampleRate = sr;
  }
  if (details.channels) {
    const ch = Number.parseInt(details.channels, 10);
    if (Number.isSafeInteger(ch) && ch > 0) metadata.audioChannels = ch;
  }
  return metadata;
}
