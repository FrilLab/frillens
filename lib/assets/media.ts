import type { AssetFormat, MediaFormat } from "../../types/asset";
import { MAX_ASSET_BYTES } from "./resource";
import { SvgStageError } from "./svg/types";

export function isMediaFile(format: AssetFormat): format is MediaFormat {
  return format === "mp4" || format === "webm" || format === "mov";
}

const MEDIA_MIME: Record<MediaFormat, string> = {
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
    const size = view.getUint32(offset);
    const type = text(bytes, offset + 4, 4);
    if (size < 8 || offset + size > bytes.length) return false;
    if (type === "ftyp" && size >= 16) {
      const brand = text(bytes, offset + 8, 4);
      header =
        format === "mov"
          ? brand === "qt  "
          : /^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash)$/.test(brand);
    }
    if (type === "moof" || type === "pssh") return false;
    if (type === "moov") {
      // Refuse protected sample entries and fragmented or encrypted metadata.
      // This conservative check may also reject metadata containing these tags.
      const metadata = new TextDecoder("latin1").decode(
        bytes.subarray(offset + 8, offset + size),
      );
      if (/encv|enca|sinf|pssh|mvex|tenc|senc/.test(metadata)) return false;
      movie = true;
    }
    if (type === "mdat" && size > 8) samples = true;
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

export function validateMediaBytes(
  bytes: Uint8Array<ArrayBuffer>,
  format: MediaFormat,
): Blob {
  if (bytes.length > MAX_ASSET_BYTES) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "media_bytes_exceeded",
    );
  }
  const ordinary =
    format === "webm" ? ordinaryWebm(bytes) : ordinaryMp4(bytes, format);
  if (!ordinary) {
    throw new SvgStageError(
      "unsupported",
      "security_validation",
      "export_restricted",
      "unsupported_or_incomplete_media_container",
    );
  }
  return new Blob([bytes], { type: MEDIA_MIME[format] });
}

export async function assertPlayableMedia(blob: Blob): Promise<void> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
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
            video.videoWidth > 0 &&
            video.videoHeight > 0 &&
            video.videoWidth <= 16384 &&
            video.videoHeight <= 16384 &&
            video.videoWidth * video.videoHeight <= 40_000_000,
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
