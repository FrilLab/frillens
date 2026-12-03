import type {
  AssetCategory,
  AssetFormat,
  MediaFormat,
} from "../../types/asset";
import { MAX_MEDIA_BYTES } from "./resource";
import { SvgStageError } from "./svg/types";

export function isMediaFile(format: AssetFormat): format is MediaFormat {
  return (
    format === "mp4" ||
    format === "webm" ||
    format === "mov" ||
    format === "mp3" ||
    format === "wav" ||
    format === "m4a" ||
    format === "ogg" ||
    format === "flac"
  );
}

export function isMediaCategory(category: AssetCategory): boolean {
  return category === "video" || category === "audio";
}

export const MEDIA_MIME: Record<MediaFormat, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

function text(bytes: Uint8Array, start: number, length: number) {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function ordinaryMp4(bytes: Uint8Array, format: MediaFormat): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let header = false;
  let movie = false;
  let samples = false;
  for (let boxes = 0; offset + 8 <= bytes.length && boxes < 4096; boxes++) {
    const declared = view.getUint32(offset);
    const type = text(bytes, offset + 4, 4);
    const headerSize = declared === 1 ? 16 : 8;
    if (offset + headerSize > bytes.length) return false;
    const size =
      declared === 1
        ? Number(view.getBigUint64(offset + 8))
        : declared === 0
          ? bytes.length - offset
          : declared;
    if (
      !Number.isSafeInteger(size) ||
      size < headerSize ||
      size > bytes.length - offset
    )
      return false;
    const start = offset + headerSize;
    if (type === "ftyp" && size >= headerSize + 8) {
      const brand = text(bytes, start, 4);
      header =
        format === "mov"
          ? brand === "qt  "
          : /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |M4A |MSNV|dash)$/.test(brand);
    }
    if (type === "moof" || type === "pssh") return false;
    if (type === "moov") {
      // Refuse protected sample entries and fragmented or encrypted metadata.
      // This conservative check may also reject metadata containing these tags.
      const metadata = new TextDecoder("latin1").decode(
        bytes.subarray(start, offset + size),
      );
      if (/encv|enca|sinf|pssh|mvex|tenc|senc/.test(metadata)) return false;
      movie = true;
    }
    if (type === "mdat" && size > headerSize) samples = true;
    offset += size;
  }
  return header && movie && samples && offset === bytes.length;
}

function ebmlInteger(bytes: Uint8Array, offset: number, isId: boolean) {
  const first = bytes[offset] ?? 0;
  if (!first) return null;
  const length = Math.clz32(first) - 23;
  if (offset + length > bytes.length || (isId && length > 4)) return null;
  let value = isId ? first : first & (0xff >> length);
  let unknown = !isId && value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const byte = bytes[offset + i] ?? 0;
    value = value * 256 + byte;
    unknown &&= byte === 255;
  }
  return Number.isSafeInteger(value) || unknown
    ? { length, value, unknown }
    : null;
}

function webmElements(bytes: Uint8Array, allowUnknownSegment = false) {
  const elements: { id: number; payload: Uint8Array }[] = [];
  let offset = 0;
  while (offset < bytes.length && elements.length < 4096) {
    const id = ebmlInteger(bytes, offset, true);
    if (!id) return null;
    const size = ebmlInteger(bytes, offset + id.length, false);
    if (!size) return null;
    const start = offset + id.length + size.length;
    if (size.unknown && !(allowUnknownSegment && id.value === 0x18538067))
      return null;
    const end = size.unknown ? bytes.length : start + size.value;
    if (end > bytes.length) return null;
    elements.push({ id: id.value, payload: bytes.subarray(start, end) });
    offset = end;
  }
  return offset === bytes.length ? elements : null;
}

function ordinaryWebm(bytes: Uint8Array): boolean {
  const top = webmElements(bytes, true);
  const header = top?.find(({ id }) => id === 0x1a45dfa3);
  const segment = top?.find(({ id }) => id === 0x18538067);
  if (!header || !segment) return false;
  const docType = webmElements(header.payload)?.find(({ id }) => id === 0x4282);
  if (docType?.payload.length !== 4 || text(docType.payload, 0, 4) !== "webm")
    return false;
  const children = webmElements(segment.payload);
  const tracks = children?.find(({ id }) => id === 0x1654ae6b);
  if (!tracks || !children?.some(({ id }) => id === 0x1f43b675)) return false;
  const entries = webmElements(tracks.payload)?.filter(({ id }) => id === 0xae);
  return Boolean(
    entries?.length &&
      entries.every(({ payload }) => {
        const fields = webmElements(payload);
        return fields && !fields.some(({ id }) => id === 0x6d80);
      }),
  );
}

function ordinaryWav(bytes: Uint8Array): boolean {
  if (
    bytes.length < 44 ||
    text(bytes, 0, 4) !== "RIFF" ||
    text(bytes, 8, 4) !== "WAVE"
  )
    return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) + 8 !== bytes.length) return false;
  let fmt = false;
  let data = false;
  let offset = 12;
  for (let i = 0; i < 4096 && offset + 8 <= bytes.length; i++) {
    const type = text(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + size > bytes.length) return false;
    if (type === "fmt " && size >= 16) {
      const codec = view.getUint16(start, true);
      fmt =
        (codec === 1 || codec === 3) &&
        view.getUint16(start + 2, true) > 0 &&
        view.getUint32(start + 4, true) > 0;
    }
    if (type === "data" && size > 0) data = true;
    offset = start + size + (size % 2);
  }
  return fmt && data && offset === bytes.length;
}

function ordinaryMp3(bytes: Uint8Array): boolean {
  let offset = 0;
  if (text(bytes, 0, 3) === "ID3") {
    if (bytes.length < 10 || bytes.subarray(6, 10).some((n) => n > 127))
      return false;
    offset = 10;
    let size = 0;
    for (const byte of bytes.subarray(6, 10)) size = size * 128 + byte;
    offset += size + ((bytes[5] ?? 0) & 16 ? 10 : 0);
  }
  let frames = 0;
  while (offset + 4 <= bytes.length && frames < 200000) {
    if (bytes.length - offset === 128 && text(bytes, offset, 3) === "TAG") {
      offset += 128;
      break;
    }
    const a = bytes[offset] ?? 0;
    const b = bytes[offset + 1] ?? 0;
    const c = bytes[offset + 2] ?? 0;
    const version = (b >> 3) & 3;
    const layer = (b >> 1) & 3;
    const rate = (c >> 2) & 3;
    const index = c >> 4;
    if (
      a !== 255 ||
      (b & 224) !== 224 ||
      version === 1 ||
      layer !== 1 ||
      rate === 3 ||
      index === 0 ||
      index === 15
    )
      return false;
    const rates = [44100, 48000, 32000];
    const sampleRate =
      (rates[rate] ?? 0) / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const bitrates =
      version === 3
        ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
        : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const length =
      Math.floor(
        ((version === 3 ? 144000 : 72000) * (bitrates[index] ?? 0)) /
          sampleRate,
      ) +
      ((c >> 1) & 1);
    if (length < 4 || offset + length > bytes.length) return false;
    offset += length;
    frames++;
  }
  return frames >= 2 && offset === bytes.length;
}

function ordinaryOgg(bytes: Uint8Array): boolean {
  let offset = 0;
  let pages = 0;
  let serial: number | undefined;
  let ended = false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (offset + 27 <= bytes.length && pages < 100000) {
    if (ended || text(bytes, offset, 4) !== "OggS" || bytes[offset + 4] !== 0)
      return false;
    const flags = bytes[offset + 5] ?? 0;
    const stream = view.getUint32(offset + 14, true);
    const count = bytes[offset + 26] ?? 0;
    const start = offset + 27 + count;
    if (start > bytes.length) return false;
    const size = bytes.subarray(offset + 27, start).reduce((a, b) => a + b, 0);
    if (start + size > bytes.length) return false;
    if (pages === 0) {
      if (
        !(flags & 2) ||
        !(
          text(bytes, start, 8) === "OpusHead" ||
          (bytes[start] === 1 && text(bytes, start + 1, 6) === "vorbis")
        )
      )
        return false;
      serial = stream;
    } else if (stream !== serial || flags & 2) return false;
    ended = Boolean(flags & 4);
    pages++;
    offset = start + size;
  }
  return pages >= 2 && ended && offset === bytes.length;
}

function ordinaryFlac(bytes: Uint8Array): boolean {
  if (text(bytes, 0, 4) !== "fLaC") return false;
  let offset = 4;
  for (let i = 0; i < 128 && offset + 4 <= bytes.length; i++) {
    const flags = bytes[offset] ?? 0;
    const size =
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0);
    if (i === 0 && ((flags & 127) !== 0 || size !== 34)) return false;
    offset += 4 + size;
    if (offset > bytes.length) return false;
    if (flags & 128) {
      return (
        offset + 4 < bytes.length &&
        bytes[offset] === 255 &&
        ((bytes[offset + 1] ?? 0) & 254) === 248
      );
    }
  }
  return false;
}

export function assertMediaStructure(
  bytes: Uint8Array,
  format: MediaFormat,
): void {
  if (bytes.length > MAX_MEDIA_BYTES) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "media_bytes_exceeded",
    );
  }
  const ordinary =
    format === "webm"
      ? ordinaryWebm(bytes)
      : format === "wav"
        ? ordinaryWav(bytes)
        : format === "mp3"
          ? ordinaryMp3(bytes)
          : format === "ogg"
            ? ordinaryOgg(bytes)
            : format === "flac"
              ? ordinaryFlac(bytes)
              : ordinaryMp4(bytes, format);
  if (!ordinary) {
    throw new SvgStageError(
      "unsupported",
      "security_validation",
      "export_restricted",
      "unsupported_or_incomplete_media_container",
    );
  }
}

export function validateMediaBytes(
  bytes: Uint8Array<ArrayBuffer>,
  format: MediaFormat,
): Blob {
  assertMediaStructure(bytes, format);
  return new Blob([bytes], { type: MEDIA_MIME[format] });
}

export async function assertPlayableMedia(blob: Blob): Promise<void> {
  const url = URL.createObjectURL(blob);
  const audio = blob.type.startsWith("audio/");
  const video = document.createElement(audio ? "audio" : "video");
  try {
    await new Promise<void>((resolve, reject) => {
      function finish(playable: boolean) {
        clearTimeout(timer);
        if (playable) resolve();
        else
          reject(
            new SvgStageError(
              "unavailable",
              "browser_decoding",
              "rendering_failed",
              "media_metadata_unavailable",
            ),
          );
      }
      const timer = setTimeout(() => finish(false), 5000);
      video.onloadedmetadata = () =>
        finish(
          Number.isFinite(video.duration) &&
            video.duration > 0 &&
            (audio ||
              (video instanceof HTMLVideoElement &&
                video.videoWidth > 0 &&
                video.videoHeight > 0 &&
                video.videoWidth <= 16384 &&
                video.videoHeight <= 16384 &&
                video.videoWidth * video.videoHeight <= 40_000_000)),
        );
      video.onerror = () => finish(false);
      video.onencrypted = () => finish(false);
      video.preload = "metadata";
      video.src = url;
    });
  } finally {
    video.onloadedmetadata = null;
    video.onerror = null;
    video.onencrypted = null;
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
