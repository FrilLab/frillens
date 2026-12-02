import type { AssetFormat, ImageFormat } from "../../types/asset";
import { looksLikeSvgText, stripUtf8Bom } from "./svg/parse";

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function isRasterFormat(
  format: AssetFormat,
): format is Exclude<ImageFormat, "svg"> {
  return (
    format === "png" ||
    format === "jpeg" ||
    format === "gif" ||
    format === "webp" ||
    format === "avif" ||
    format === "bmp" ||
    format === "ico"
  );
}

export function matchesRasterSignature(
  bytes: Uint8Array,
  format: Exclude<ImageFormat, "svg">,
): boolean {
  switch (format) {
    case "png":
      return [137, 80, 78, 71, 13, 10, 26, 10].every(
        (value, index) => bytes[index] === value,
      );
    case "jpeg":
      return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case "gif":
      return ["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6));
    case "webp":
      return ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
    case "bmp":
      return bytes.length >= 26 && ascii(bytes, 0, 2) === "BM";
    case "ico":
      return (
        bytes.length >= 22 &&
        bytes[0] === 0 &&
        bytes[1] === 0 &&
        bytes[2] === 1 &&
        bytes[3] === 0
      );
    case "avif": {
      if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return false;
      const end = Math.min(
        bytes.length,
        new DataView(bytes.buffer, bytes.byteOffset).getUint32(0),
        256,
      );
      if (["avif", "avis"].includes(ascii(bytes, 8, 4))) return true;
      for (let offset = 16; offset + 4 <= end; offset += 4) {
        if (["avif", "avis"].includes(ascii(bytes, offset, 4))) return true;
      }
      return false;
    }
  }
}

export function sniffImageFormat(bytes: Uint8Array): ImageFormat | null {
  if (bytes.length === 0) return null;
  for (const format of [
    "png",
    "jpeg",
    "gif",
    "webp",
    "avif",
    "bmp",
    "ico",
  ] as const) {
    if (matchesRasterSignature(bytes, format)) return format;
  }
  const headBytes = bytes.subarray(0, Math.min(bytes.length, 4096));
  try {
    const head = stripUtf8Bom(
      new TextDecoder("utf-8", { fatal: false }).decode(headBytes),
    );
    if (looksLikeSvgText(head)) return "svg";
  } catch {
    return null;
  }
  return null;
}
