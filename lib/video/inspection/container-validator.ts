import type { VideoContainerFormat } from "../../../types/video";
import { boxBody, parseTopLevelBoxes } from "../processing/mp4-boxes";
import { hasMp4ProtectionBoxes } from "../security/protected-media-detector";

export type MediaBinaryRole =
  | "manifest"
  | "progressive_media"
  | "init_segment"
  | "media_segment"
  | "image"
  | "non_media"
  | "unknown";

export interface MpegTsValidationResult {
  valid: boolean;
  packetCount: number;
  hasPat: boolean;
  reason?: string | undefined;
}

export interface IsoBmffValidationResult {
  valid: boolean;
  role: MediaBinaryRole;
  container: VideoContainerFormat;
  category: "video" | "audio";
  mimeType?: string | undefined;
  protected: boolean;
  isInitSegment: boolean;
  isMediaFragment: boolean;
  reason?: string | undefined;
}

export type SegmentContainerKind =
  | "ts"
  | "fmp4_init"
  | "fmp4_media"
  | "progressive_mp4"
  | "protected"
  | "image"
  | "non_media"
  | "invalid"
  | "unsupported";

export interface SegmentContainerCheck {
  kind: SegmentContainerKind;
  container: VideoContainerFormat;
  reason?: string | undefined;
}

const TS_PACKET_SIZE = 188;
const MAX_TS_PACKETS_TO_CHECK = 32;

const IMAGE_FTYP_BRANDS = new Set([
  "avif",
  "avis",
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "mif1",
  "msf1",
]);

const VALID_MEDIA_FTYP_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "iso7",
  "iso8",
  "iso9",
  "mp41",
  "mp42",
  "avc1",
  "M4V ",
  "M4A ",
  "M4B ",
  "qt  ",
  "MSNV",
  "dash",
  "cmfc",
  "cmf2",
  "msdh",
  "msix",
  "mp71",
  "f4v ",
]);

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  if (start < 0 || start + len > bytes.length) return "";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[start + i] ?? 0);
  }
  return out;
}

function isPrintableFourCc(bytes: Uint8Array, offset: number): boolean {
  if (offset + 4 > bytes.length) return false;
  for (let i = 0; i < 4; i++) {
    const ch = bytes[offset + i] ?? 0;
    if (ch < 0x20 || ch > 0x7e) return false;
  }
  return true;
}

/**
 * Recognizes common raster/vector image binary signatures so real images
 * (JPEG, PNG, GIF, WebP, BMP, ICO, SVG, AVIF) are never misclassified as video.
 */
export function isKnownImageBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // JPEG (SOI + marker)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // PNG
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true;
  }
  // GIF87a / GIF89a
  if (bytes.length >= 6) {
    const sig = readAscii(bytes, 0, 6);
    if (sig === "GIF87a" || sig === "GIF89a") return true;
  }
  // WebP
  if (
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === "RIFF" &&
    readAscii(bytes, 8, 4) === "WEBP"
  ) {
    return true;
  }
  // BMP
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dibSize = view.getUint32(14, true);
    if (
      dibSize === 12 ||
      dibSize === 40 ||
      dibSize === 52 ||
      dibSize === 56 ||
      dibSize === 108 ||
      dibSize === 124
    ) {
      return true;
    }
  }
  // ICO
  if (
    bytes.length >= 22 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00
  ) {
    return true;
  }
  // AVIF / HEIF ISO BMFF image brands
  if (bytes.length >= 16 && readAscii(bytes, 4, 4) === "ftyp") {
    const major = readAscii(bytes, 8, 4);
    if (IMAGE_FTYP_BRANDS.has(major)) return true;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const size = Math.min(bytes.length, view.getUint32(0, false), 256);
    for (let off = 16; off + 4 <= size; off += 4) {
      if (IMAGE_FTYP_BRANDS.has(readAscii(bytes, off, 4))) return true;
    }
  }
  return false;
}

/**
 * Recognizes obvious non-media text payloads (HTML error pages, JSON API responses,
 * plain scripts/styles) so they are never treated as valid media containers.
 */
export function isKnownNonMediaTextBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 2) return false;
  const sample = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.length, 512)))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (!sample) return false;
  if (
    sample.startsWith("#EXTM3U") ||
    /^(?:<\?xml[\s\S]{0,200})?<MPD\b/i.test(sample)
  ) {
    return false;
  }
  if (
    /^<(?:!doctype\s+html|html|head|body|script|svg|title|meta)\b/i.test(sample)
  ) {
    return true;
  }
  if (
    (sample.startsWith("{") && /^\{[\s\S]{0,200}"/.test(sample)) ||
    (sample.startsWith("[") &&
      /^\[[\s\S]{0,120}(?:\{|"|true|false|null|\d)/.test(sample))
  ) {
    return true;
  }
  return false;
}

/**
 * Structurally validates 188-byte MPEG-TS packet framing (ISO/IEC 13818-1).
 * Never accepts a single 0x47 sync byte or short text starting with 'G'.
 */
export function validateMpegTsStructure(
  bytes: Uint8Array,
  options: { strict?: boolean | undefined } = {},
): MpegTsValidationResult {
  const strict = options.strict ?? true;
  if (bytes.length < TS_PACKET_SIZE) {
    return {
      valid: false,
      packetCount: 0,
      hasPat: false,
      reason: "ts_too_short",
    };
  }
  if (bytes[0] !== 0x47) {
    return {
      valid: false,
      packetCount: 0,
      hasPat: false,
      reason: "ts_missing_sync_byte",
    };
  }

  const fullPackets = Math.floor(bytes.length / TS_PACKET_SIZE);
  // Require at least 2 aligned 188-byte packets unless strict single-packet buffer.
  if (fullPackets < 2 && !(strict && bytes.length === TS_PACKET_SIZE)) {
    return {
      valid: false,
      packetCount: fullPackets,
      hasPat: false,
      reason: "ts_unaligned_single_packet",
    };
  }

  const packetsToInspect = Math.min(fullPackets, MAX_TS_PACKETS_TO_CHECK);
  let hasPat = false;

  for (let i = 0; i < packetsToInspect; i++) {
    const offset = i * TS_PACKET_SIZE;
    if (bytes[offset] !== 0x47) {
      return {
        valid: false,
        packetCount: i,
        hasPat,
        reason: "ts_sync_lost",
      };
    }
    const b1 = bytes[offset + 1] ?? 0;
    const b2 = bytes[offset + 2] ?? 0;
    const b3 = bytes[offset + 3] ?? 0;
    const tei = Boolean(b1 & 0x80);
    if (tei) {
      return {
        valid: false,
        packetCount: i,
        hasPat,
        reason: "ts_transport_error_indicator",
      };
    }
    const afc = (b3 >>> 4) & 0x03;
    if (strict && afc === 0) {
      return {
        valid: false,
        packetCount: i,
        hasPat,
        reason: "ts_reserved_adaptation_control",
      };
    }
    if (afc === 2 || afc === 3) {
      const adaptLen = bytes[offset + 4] ?? 0;
      const maxAdapt = afc === 2 ? 183 : 182;
      if (adaptLen > maxAdapt) {
        return {
          valid: false,
          packetCount: i,
          hasPat,
          reason: "ts_invalid_adaptation_length",
        };
      }
    }
    const pid = ((b1 & 0x1f) << 8) | b2;
    if (pid === 0) hasPat = true;
  }

  // Also check sync byte at byte 376 if buffer extends past 2 full packets.
  if (bytes.length > 2 * TS_PACKET_SIZE && bytes[2 * TS_PACKET_SIZE] !== 0x47) {
    return {
      valid: false,
      packetCount: fullPackets,
      hasPat,
      reason: "ts_third_packet_sync_lost",
    };
  }

  // Also verify sync byte on the final full packet to catch truncated/non-TS tails
  // when checking multi-packet segments.
  if (fullPackets > packetsToInspect) {
    const lastOffset = (fullPackets - 1) * TS_PACKET_SIZE;
    if (bytes[lastOffset] !== 0x47) {
      return {
        valid: false,
        packetCount: fullPackets,
        hasPat,
        reason: "ts_tail_sync_lost",
      };
    }
  }

  return { valid: true, packetCount: fullPackets, hasPat };
}

function classifyFtypBrand(brand: string): {
  container: VideoContainerFormat;
  category: "video" | "audio";
  mimeType: string;
  isFragmentedBrand: boolean;
  isValidBrand: boolean;
} {
  if (brand === "qt  ") {
    return {
      container: "mov",
      category: "video",
      mimeType: "video/quicktime",
      isFragmentedBrand: false,
      isValidBrand: true,
    };
  }
  if (brand === "M4A " || brand === "M4B ") {
    return {
      container: "m4a",
      category: "audio",
      mimeType: "audio/mp4",
      isFragmentedBrand: false,
      isValidBrand: true,
    };
  }
  if (brand === "M4V ") {
    return {
      container: "m4v",
      category: "video",
      mimeType: "video/x-m4v",
      isFragmentedBrand: false,
      isValidBrand: true,
    };
  }
  if (brand.startsWith("3gp")) {
    return {
      container: "3gp",
      category: "video",
      mimeType: "video/3gpp",
      isFragmentedBrand: false,
      isValidBrand: true,
    };
  }
  const isFragmentedBrand =
    brand === "dash" ||
    brand === "cmfc" ||
    brand === "cmf2" ||
    brand === "msdh" ||
    brand === "msix" ||
    brand === "iso5" ||
    brand === "iso6";
  return {
    container: isFragmentedBrand ? "fmp4" : "mp4",
    category: "video",
    mimeType: "video/mp4",
    isFragmentedBrand,
    isValidBrand: VALID_MEDIA_FTYP_BRANDS.has(brand),
  };
}

function validateMoovStructure(moovBody: Uint8Array): {
  valid: boolean;
  hasMvex: boolean;
  hasAudioOnly: boolean;
  trackCount: number;
  reason?: string | undefined;
} {
  const children = parseTopLevelBoxes(moovBody);
  const consumed = children.reduce((acc, b) => acc + b.size, 0);
  if (children.length === 0 || consumed !== moovBody.byteLength) {
    return {
      valid: false,
      hasMvex: false,
      hasAudioOnly: false,
      trackCount: 0,
      reason: "invalid_moov_children",
    };
  }
  const hasMvhd = children.some((b) => b.type === "mvhd");
  const traks = children.filter((b) => b.type === "trak");
  const hasMvex = children.some((b) => b.type === "mvex");
  if (!hasMvhd || traks.length === 0) {
    return {
      valid: false,
      hasMvex,
      hasAudioOnly: false,
      trackCount: traks.length,
      reason: "incomplete_moov_metadata",
    };
  }
  let videoTracks = 0;
  let audioTracks = 0;
  for (const trak of traks) {
    const trakChildren = parseTopLevelBoxes(boxBody(trak));
    const mdia = trakChildren.find((b) => b.type === "mdia");
    if (!mdia) {
      return {
        valid: false,
        hasMvex,
        hasAudioOnly: false,
        trackCount: traks.length,
        reason: "trak_missing_mdia",
      };
    }
    const mdiaChildren = parseTopLevelBoxes(boxBody(mdia));
    const hdlr = mdiaChildren.find((b) => b.type === "hdlr");
    if (!hdlr || boxBody(hdlr).byteLength < 12) {
      return {
        valid: false,
        hasMvex,
        hasAudioOnly: false,
        trackCount: traks.length,
        reason: "mdia_missing_hdlr",
      };
    }
    const handlerType = readAscii(boxBody(hdlr), 8, 4);
    if (handlerType === "vide") videoTracks++;
    else if (handlerType === "soun") audioTracks++;
  }
  return {
    valid: true,
    hasMvex,
    hasAudioOnly: videoTracks === 0 && audioTracks > 0,
    trackCount: traks.length,
  };
}

function validateMoofBox(moofBody: Uint8Array): boolean {
  const children = parseTopLevelBoxes(moofBody);
  if (children.length === 0) return false;
  const consumed = children.reduce((acc, b) => acc + b.size, 0);
  if (consumed !== moofBody.byteLength) return false;
  const hasMfhd = children.some((b) => b.type === "mfhd" && b.size >= 16);
  const trafs = children.filter((b) => b.type === "traf");
  if (!hasMfhd || trafs.length === 0) return false;
  for (const traf of trafs) {
    const trafChildren = parseTopLevelBoxes(boxBody(traf));
    if (
      trafChildren.reduce((acc, b) => acc + b.size, 0) !==
      boxBody(traf).byteLength
    ) {
      return false;
    }
    if (!trafChildren.some((b) => b.type === "tfhd" && b.size >= 16)) {
      return false;
    }
  }
  return true;
}

/**
 * Structurally validates ISO BMFF containers (progressive MP4/MOV/M4A,
 * fMP4 initialization segments, and fMP4 media fragments).
 */
export function validateIsoBmffStructure(
  bytes: Uint8Array,
  options: {
    allowPrefixOnly?: boolean | undefined;
    totalLength?: number | undefined;
  } = {},
): IsoBmffValidationResult {
  const invalid = (reason: string): IsoBmffValidationResult => ({
    valid: false,
    role: "non_media",
    container: "unknown",
    category: "video",
    protected: false,
    isInitSegment: false,
    isMediaFragment: false,
    reason,
  });

  if (bytes.length < 8 || !isPrintableFourCc(bytes, 4)) {
    return invalid("invalid_iso_box_header");
  }

  if (hasMp4ProtectionBoxes(bytes)) {
    return {
      valid: false,
      role: "unknown",
      container: "mp4",
      category: "video",
      mimeType: "video/mp4",
      protected: true,
      isInitSegment: false,
      isMediaFragment: false,
      reason: "mp4_protection_box_detected",
    };
  }

  const isPrefixOnly =
    Boolean(options.allowPrefixOnly) &&
    (options.totalLength === undefined || options.totalLength > bytes.length);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let boxCount = 0;
  let ftypBrand: string | null = null;
  let ftypComplete = false;
  let hasStyp = false;
  let hasSidx = false;
  let hasMoof = false;
  let hasMdat = false;
  let moovValid = false;
  let moovHasMvex = false;
  let moovAudioOnly = false;
  let moovSeen = false;
  let moofValid = true;
  let partialTailBox = false;

  while (offset + 8 <= bytes.length && boxCount < 4096) {
    if (!isPrintableFourCc(bytes, offset + 4)) {
      if (
        isPrefixOnly &&
        ftypComplete &&
        bytes.subarray(offset).every((byte) => byte === 0)
      ) {
        partialTailBox = true;
        break;
      }
      return invalid("invalid_box_fourcc");
    }
    const rawSize = view.getUint32(offset, false);
    const type = readAscii(bytes, offset + 4, 4);
    const headerSize = rawSize === 1 ? 16 : 8;
    if (offset + headerSize > bytes.length) {
      if (isPrefixOnly && boxCount > 0) {
        partialTailBox = true;
        break;
      }
      return invalid("truncated_box_header");
    }
    const size =
      rawSize === 1
        ? Number(view.getBigUint64(offset + 8, false))
        : rawSize === 0
          ? isPrefixOnly && options.totalLength !== undefined
            ? options.totalLength - offset
            : bytes.length - offset
          : rawSize;

    if (!Number.isSafeInteger(size) || size < headerSize) {
      return invalid("invalid_box_size");
    }

    const boxEnd = offset + size;
    const isCompleteInBuffer = boxEnd <= bytes.length;

    if (!isCompleteInBuffer) {
      if (options.totalLength !== undefined && boxEnd > options.totalLength) {
        return invalid("box_exceeds_total_length");
      }
      if (!isPrefixOnly) {
        return invalid("truncated_iso_box");
      }
      // In prefix-only mode, a short 12-byte magic prefix of a valid ftyp box
      // (size >= 16 and <= 256, unknown totalLength) can identify the brand.
      if (type === "ftyp") {
        if (
          options.totalLength === undefined &&
          offset === 0 &&
          size >= headerSize + 8 &&
          size <= 256 &&
          bytes.length >= headerSize + 4
        ) {
          const major = readAscii(bytes, headerSize, 4);
          if (IMAGE_FTYP_BRANDS.has(major)) {
            return {
              valid: false,
              role: "image",
              container: "unknown",
              category: "video",
              protected: false,
              isInitSegment: false,
              isMediaFragment: false,
              reason: "iso_image_brand",
            };
          }
          ftypBrand = major;
          ftypComplete = true;
          partialTailBox = true;
          break;
        }
        return invalid("truncated_ftyp_box");
      }
      if (type === "moof") hasMoof = true;
      if (type === "mdat") hasMdat = true;
      if (type === "moov") moovSeen = true;
      partialTailBox = true;
      break;
    }

    const body = bytes.subarray(offset + headerSize, boxEnd);

    if (type === "ftyp") {
      if (size < headerSize + 8) return invalid("truncated_ftyp_box");
      const major = readAscii(body, 0, 4);
      if (IMAGE_FTYP_BRANDS.has(major)) {
        return {
          valid: false,
          role: "image",
          container: "unknown",
          category: "video",
          protected: false,
          isInitSegment: false,
          isMediaFragment: false,
          reason: "iso_image_brand",
        };
      }
      for (let off = 8; off + 4 <= Math.min(body.byteLength, 256); off += 4) {
        if (IMAGE_FTYP_BRANDS.has(readAscii(body, off, 4))) {
          return {
            valid: false,
            role: "image",
            container: "unknown",
            category: "video",
            protected: false,
            isInitSegment: false,
            isMediaFragment: false,
            reason: "iso_image_compat_brand",
          };
        }
      }
      ftypBrand = major;
      ftypComplete = true;
    } else if (type === "styp") {
      if (size < headerSize + 8) return invalid("truncated_styp_box");
      hasStyp = true;
    } else if (type === "sidx") {
      if (size < headerSize + 12) return invalid("truncated_sidx_box");
      hasSidx = true;
    } else if (type === "moov") {
      moovSeen = true;
      const checkedMoov = validateMoovStructure(body);
      if (!checkedMoov.valid) {
        return invalid(checkedMoov.reason ?? "invalid_moov");
      }
      moovValid = true;
      moovHasMvex = checkedMoov.hasMvex;
      moovAudioOnly = checkedMoov.hasAudioOnly;
    } else if (type === "moof") {
      hasMoof = true;
      if (!validateMoofBox(body)) {
        moofValid = false;
        return invalid("invalid_moof_box");
      }
    } else if (type === "mdat") {
      hasMdat = true;
    }

    offset = boxEnd;
    boxCount++;
  }

  if (!partialTailBox && offset !== bytes.length) {
    return invalid("trailing_unparsed_bytes");
  }
  if (!moofValid) return invalid("invalid_moof_box");

  // 1. fMP4 media fragment (styp / sidx / moof + mdat, no ftyp)
  if (!ftypComplete && (hasStyp || hasSidx || hasMoof)) {
    if (!isPrefixOnly && (!hasMoof || !hasMdat)) {
      return invalid("incomplete_fmp4_media_fragment");
    }
    return {
      valid: true,
      role: "media_segment",
      container: "fmp4",
      category: "video",
      mimeType: "video/iso.segment",
      protected: false,
      isInitSegment: false,
      isMediaFragment: true,
    };
  }

  if (!ftypComplete || !ftypBrand) {
    return invalid("missing_ftyp_box");
  }

  const brandInfo = classifyFtypBrand(ftypBrand);
  if (!brandInfo.isValidBrand) {
    return invalid("unsupported_ftyp_brand");
  }

  // 2. fMP4 initialization segment (ftyp + moov with mvex, no moof/mdat)
  if (moovValid && moovHasMvex && !hasMoof && !hasMdat) {
    return {
      valid: true,
      role: "init_segment",
      container: "fmp4",
      category: moovAudioOnly ? "audio" : brandInfo.category,
      mimeType: moovAudioOnly ? "audio/mp4" : "video/mp4",
      protected: false,
      isInitSegment: true,
      isMediaFragment: false,
    };
  }

  // 3. Complete fMP4 file (ftyp + moov(mvex) + moof + mdat) or progressive MP4
  if (moovValid && moovHasMvex && hasMoof) {
    if (!isPrefixOnly && !hasMdat) {
      return invalid("incomplete_fragmented_mp4");
    }
    return {
      valid: true,
      role: "progressive_media",
      container: "mp4",
      category: moovAudioOnly ? "audio" : brandInfo.category,
      mimeType: moovAudioOnly ? "audio/mp4" : "video/mp4",
      protected: false,
      isInitSegment: false,
      isMediaFragment: false,
    };
  }

  // 4. Progressive MP4 / MOV / M4A / M4V / 3GP
  if (!isPrefixOnly) {
    if (!moovSeen || !moovValid || !hasMdat) {
      return invalid("incomplete_progressive_mp4");
    }
  } else {
    // Prefix-only: if the whole file had only ftyp and zero other bytes when complete,
    // that was handled by !isPrefixOnly above. Here totalLength > bytes.length (or unknown).
    // If moov was fully present in the prefix and failed validation, we already returned invalid.
    // A 32-byte ftyp-only prefix with unknown totalLength is still a valid prefix of an MP4.
  }

  const finalCategory =
    moovValid && moovAudioOnly ? "audio" : brandInfo.category;
  const finalContainer =
    finalCategory === "audio" && brandInfo.container === "mp4"
      ? "m4a"
      : brandInfo.container;

  return {
    valid: true,
    role: "progressive_media",
    container: finalContainer,
    category: finalCategory,
    mimeType: finalCategory === "audio" ? "audio/mp4" : brandInfo.mimeType,
    protected: false,
    isInitSegment: false,
    isMediaFragment: false,
  };
}

/**
 * Inspects actual fetched streaming segment bytes (HLS/DASH) to determine and
 * validate the real binary container without trusting filename extensions.
 */
export function inspectStreamingSegmentBytes(
  bytes: Uint8Array,
): SegmentContainerCheck {
  if (bytes.byteLength < 8) {
    return {
      kind: "invalid",
      container: "unknown",
      reason: "segment_too_short",
    };
  }
  if (hasMp4ProtectionBoxes(bytes)) {
    return {
      kind: "protected",
      container: "fmp4",
      reason: "mp4_protection_box_detected",
    };
  }
  if (isKnownImageBytes(bytes)) {
    return { kind: "image", container: "unknown", reason: "segment_is_image" };
  }
  if (isKnownNonMediaTextBytes(bytes)) {
    return {
      kind: "non_media",
      container: "unknown",
      reason: "segment_is_non_media_text",
    };
  }

  // Check ISO BMFF first (ftyp/styp/sidx/moof)
  const boxType = readAscii(bytes, 4, 4);
  if (
    boxType === "ftyp" ||
    boxType === "styp" ||
    boxType === "sidx" ||
    boxType === "moof" ||
    boxType === "free" ||
    boxType === "moov"
  ) {
    const iso = validateIsoBmffStructure(bytes, { allowPrefixOnly: false });
    if (iso.protected) {
      return {
        kind: "protected",
        container: "fmp4",
        reason: iso.reason,
      };
    }
    if (iso.role === "image") {
      return { kind: "image", container: "unknown", reason: iso.reason };
    }
    if (iso.valid) {
      if (iso.isInitSegment) {
        return { kind: "fmp4_init", container: "fmp4" };
      }
      if (iso.isMediaFragment) {
        return { kind: "fmp4_media", container: "fmp4" };
      }
      return { kind: "progressive_mp4", container: iso.container };
    }
    return {
      kind: "invalid",
      container: "unknown",
      reason: iso.reason ?? "invalid_iso_segment",
    };
  }

  // Check 188-byte MPEG-TS packet framing
  if (bytes[0] === 0x47) {
    const ts = validateMpegTsStructure(bytes);
    if (ts.valid) {
      return { kind: "ts", container: "ts" };
    }
    return {
      kind: "invalid",
      container: "unknown",
      reason: ts.reason ?? "invalid_ts_segment",
    };
  }

  // Check unsupported containers (EBML/WebM/MKV, Ogg, RIFF/AVI/WAV, FLV)
  if (
    (bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3) ||
    readAscii(bytes, 0, 4) === "OggS" ||
    readAscii(bytes, 0, 4) === "RIFF" ||
    readAscii(bytes, 0, 3) === "FLV"
  ) {
    return {
      kind: "unsupported",
      container: "unknown",
      reason: "unsupported_streaming_segment_container",
    };
  }

  return {
    kind: "invalid",
    container: "unknown",
    reason: "unrecognized_segment_bytes",
  };
}

export interface Fmp4InitTrackInfo {
  trackId: number;
  handlerType: string;
  timescale: number;
  stsdBytes: Uint8Array;
}

export interface Fmp4InitTrackProfile {
  tracks: Fmp4InitTrackInfo[];
  trackIds: ReadonlySet<number>;
}

/**
 * Extracts track IDs, handler types, timescales, and sample description (stsd)
 * payloads from a structurally validated fMP4 initialization segment.
 */
export function extractFmp4InitTrackProfile(
  initBytes: Uint8Array,
): Fmp4InitTrackProfile | null {
  const topBoxes = parseTopLevelBoxes(initBytes);
  const moov = topBoxes.find((b) => b.type === "moov");
  if (!moov) return null;

  const tracks: Fmp4InitTrackInfo[] = [];
  const trackIds = new Set<number>();

  for (const child of parseTopLevelBoxes(boxBody(moov))) {
    if (child.type !== "trak") continue;
    const trakBoxes = parseTopLevelBoxes(boxBody(child));
    const tkhd = trakBoxes.find((b) => b.type === "tkhd");
    const mdia = trakBoxes.find((b) => b.type === "mdia");
    if (!tkhd || !mdia) return null;

    const tkhdBody = boxBody(tkhd);
    const tkhdVersion = tkhdBody[0] ?? 0;
    const tkhdIdOff = tkhdVersion === 1 ? 20 : 12;
    if (tkhdIdOff + 4 > tkhdBody.byteLength) return null;
    const trackId = new DataView(
      tkhdBody.buffer,
      tkhdBody.byteOffset,
      tkhdBody.byteLength,
    ).getUint32(tkhdIdOff, false);

    const mdiaBoxes = parseTopLevelBoxes(boxBody(mdia));
    const mdhd = mdiaBoxes.find((b) => b.type === "mdhd");
    const hdlr = mdiaBoxes.find((b) => b.type === "hdlr");
    const minf = mdiaBoxes.find((b) => b.type === "minf");
    if (!mdhd || !hdlr || !minf) return null;

    const mdhdBody = boxBody(mdhd);
    const mdhdVersion = mdhdBody[0] ?? 0;
    const timescaleOff = mdhdVersion === 1 ? 20 : 12;
    if (timescaleOff + 4 > mdhdBody.byteLength) return null;
    const timescale = new DataView(
      mdhdBody.buffer,
      mdhdBody.byteOffset,
      mdhdBody.byteLength,
    ).getUint32(timescaleOff, false);

    const hdlrBody = boxBody(hdlr);
    if (hdlrBody.byteLength < 12) return null;
    const handlerType = readAscii(hdlrBody, 8, 4);

    const minfBoxes = parseTopLevelBoxes(boxBody(minf));
    const stbl = minfBoxes.find((b) => b.type === "stbl");
    const stblBoxes = stbl ? parseTopLevelBoxes(boxBody(stbl)) : [];
    const stsd = stblBoxes.find((b) => b.type === "stsd");
    if (!stsd) return null;

    if (trackId === 0 || timescale === 0 || trackIds.has(trackId)) {
      return null;
    }
    tracks.push({
      trackId,
      handlerType,
      timescale,
      stsdBytes: boxBody(stsd),
    });
    trackIds.add(trackId);
  }

  if (tracks.length === 0) return null;
  return { tracks, trackIds };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Checks whether a newly encountered EXT-X-MAP initialization segment is
 * structurally compatible with the active muxer initialization segment.
 * Incompatible codec, resolution/SPS/PPS, timescale, or track-layout changes
 * are rejected rather than producing a corrupted output file.
 */
export function areFmp4InitSegmentsCompatible(
  activeInitBytes: Uint8Array,
  nextInitBytes: Uint8Array,
): {
  compatible: boolean;
  protected?: boolean | undefined;
  reason?: string | undefined;
} {
  const nextIso = validateIsoBmffStructure(nextInitBytes, {
    allowPrefixOnly: false,
  });
  if (nextIso.protected) {
    return {
      compatible: false,
      protected: true,
      reason: nextIso.reason ?? "mp4_protection_box_detected",
    };
  }
  if (!nextIso.valid || !nextIso.isInitSegment) {
    return {
      compatible: false,
      reason: nextIso.reason ?? "invalid_fmp4_init_segment",
    };
  }

  // Fragment headers may rely on defaults in mvex/trex. Identical
  // sample descriptions alone do not establish compatible fragment timing.
  const getMvex = (bytes: Uint8Array) => {
    const moov = parseTopLevelBoxes(bytes).find((box) => box.type === "moov");
    return moov
      ? parseTopLevelBoxes(boxBody(moov)).find((box) => box.type === "mvex")
      : undefined;
  };
  const activeMvex = getMvex(activeInitBytes);
  const nextMvex = getMvex(nextInitBytes);
  if (
    !activeMvex ||
    !nextMvex ||
    !bytesEqual(boxBody(activeMvex), boxBody(nextMvex))
  ) {
    return { compatible: false, reason: "init_fragment_defaults_changed" };
  }

  const activeProfile = extractFmp4InitTrackProfile(activeInitBytes);
  const nextProfile = extractFmp4InitTrackProfile(nextInitBytes);
  if (!activeProfile || !nextProfile) {
    return { compatible: false, reason: "incomplete_init_moov_tracks" };
  }
  if (activeProfile.tracks.length !== nextProfile.tracks.length) {
    return { compatible: false, reason: "init_track_count_changed" };
  }
  for (let i = 0; i < activeProfile.tracks.length; i++) {
    const a = activeProfile.tracks[i];
    const b = nextProfile.tracks[i];
    if (!a || !b) {
      return { compatible: false, reason: "incomplete_init_moov_tracks" };
    }
    if (a.trackId !== b.trackId) {
      return { compatible: false, reason: "init_track_id_changed" };
    }
    if (a.handlerType !== b.handlerType) {
      return { compatible: false, reason: "init_handler_type_changed" };
    }
    if (a.timescale !== b.timescale) {
      return { compatible: false, reason: "init_timescale_changed" };
    }
    if (!bytesEqual(a.stsdBytes, b.stsdBytes)) {
      return { compatible: false, reason: "init_sample_description_changed" };
    }
  }
  return { compatible: true };
}

/**
 * Validates that an fMP4 media fragment is structurally valid, unprotected,
 * contains no spliced top-level moov box, and references only track_IDs
 * declared in the active initialization segment.
 */
export function validateFmp4FragmentCompatibility(
  fragmentBytes: Uint8Array,
  initProfile: Fmp4InitTrackProfile,
): {
  compatible: boolean;
  code?: "PROTECTED_MEDIA" | "UNSUPPORTED_CONTAINER" | "INVALID_MEDIA";
  reason?: string | undefined;
} {
  const checked = inspectStreamingSegmentBytes(fragmentBytes);
  if (checked.kind === "protected") {
    return {
      compatible: false,
      code: "PROTECTED_MEDIA",
      reason: checked.reason ?? "mp4_protection_box_detected",
    };
  }
  if (checked.kind === "fmp4_init" || checked.kind === "progressive_mp4") {
    return {
      compatible: false,
      code: "UNSUPPORTED_CONTAINER",
      reason: "unexpected_moov_in_media_fragment",
    };
  }
  if (checked.kind === "ts") {
    return {
      compatible: false,
      code: "UNSUPPORTED_CONTAINER",
      reason: "mixed_container_ts_in_fmp4_stream",
    };
  }
  if (checked.kind === "unsupported") {
    return {
      compatible: false,
      code: "UNSUPPORTED_CONTAINER",
      reason: checked.reason ?? "unsupported_segment_container",
    };
  }
  if (checked.kind !== "fmp4_media") {
    return {
      compatible: false,
      code: "INVALID_MEDIA",
      reason: checked.reason ?? "invalid_fmp4_media_segment",
    };
  }

  const topBoxes = parseTopLevelBoxes(fragmentBytes);
  let checkedTfhdCount = 0;
  for (const box of topBoxes) {
    if (box.type !== "moof") continue;
    for (const child of parseTopLevelBoxes(boxBody(box))) {
      if (child.type !== "traf") continue;
      const trafChildren = parseTopLevelBoxes(boxBody(child));
      const tfhd = trafChildren.find((b) => b.type === "tfhd");
      if (!tfhd) {
        return {
          compatible: false,
          code: "INVALID_MEDIA",
          reason: "missing_tfhd_in_fragment",
        };
      }
      const tfhdBody = boxBody(tfhd);
      if (tfhdBody.byteLength < 8) {
        return {
          compatible: false,
          code: "INVALID_MEDIA",
          reason: "truncated_tfhd_in_fragment",
        };
      }
      const trackId = new DataView(
        tfhdBody.buffer,
        tfhdBody.byteOffset,
        tfhdBody.byteLength,
      ).getUint32(4, false);
      if (!initProfile.trackIds.has(trackId)) {
        return {
          compatible: false,
          code: "UNSUPPORTED_CONTAINER",
          reason: "fragment_track_id_mismatch",
        };
      }
      checkedTfhdCount++;
    }
  }

  if (checkedTfhdCount === 0) {
    return {
      compatible: false,
      code: "INVALID_MEDIA",
      reason: "missing_traf_in_fragment",
    };
  }

  return { compatible: true };
}
