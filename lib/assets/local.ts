import type { ImageFormat } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import { decodeAssetBytes, validatedImageBlob } from "./content";
import { SvgStageError } from "./svg/types";

export const MAX_DATA_URL = 128 * 1024;
export const MAX_LOCAL_TOTAL = 1024 * 1024;

export function imageFormat(mime: string): ImageFormat | null {
  const format = classifyAssetMimeType(mime)?.format;
  return format &&
    format !== "unknown" &&
    format !== "glb" &&
    format !== "gltf" &&
    format !== "ktx2" &&
    format !== "hdr"
    ? format
    : null;
}

export function dataImage(value: string): Blob {
  if (value.length > MAX_DATA_URL || !value.startsWith("data:")) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "data_url_oversize",
    );
  }
  const comma = value.indexOf(",");
  if (comma < 0) {
    throw new SvgStageError(
      "invalid",
      "decoding",
      "invalid_svg",
      "malformed_data_url",
    );
  }
  const header = value.slice(5, comma);
  const parts = header.toLowerCase().split(";");
  const format = imageFormat(parts[0] ?? "");
  if (!format) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "unsupported_data_url_mime",
    );
  }
  const params = parts.slice(1).filter(Boolean);
  if (
    params.some(
      (p) =>
        p !== "base64" &&
        p !== "charset=utf-8" &&
        p !== "utf8" &&
        p !== "utf-8",
    )
  ) {
    throw new SvgStageError(
      "unsupported",
      "decoding",
      "invalid_svg",
      "unsupported_data_url_param",
    );
  }
  const payload = value.slice(comma + 1);
  if (params.includes("base64")) {
    let decodedPayload = payload;
    if (payload.includes("%")) {
      try {
        decodedPayload = decodeURIComponent(payload);
      } catch {
        throw new SvgStageError(
          "invalid",
          "decoding",
          "invalid_svg",
          "invalid_base64_percent_encoding",
        );
      }
    }
    return validatedImageBlob(
      decodeAssetBytes(decodedPayload, "base64", format),
      format,
    );
  }

  // Decode percent-encoded octets. For SVG text data URLs, allow UTF-8 characters.
  if (format === "svg") {
    const output: number[] = [];
    const encoder = new TextEncoder();
    for (let i = 0; i < payload.length; i++) {
      const char = payload[i];
      if (char === "%") {
        const hex = payload.slice(i + 1, i + 3);
        if (!/^[0-9a-f]{2}$/i.test(hex)) {
          throw new SvgStageError(
            "invalid",
            "decoding",
            "invalid_svg",
            "invalid_percent_escape",
          );
        }
        output.push(Number.parseInt(hex, 16));
        i += 2;
      } else if (char) {
        const code = char.charCodeAt(0);
        if (code <= 127) {
          output.push(code);
        } else {
          for (const b of encoder.encode(char)) output.push(b);
        }
      }
    }
    return validatedImageBlob(Uint8Array.from(output), format);
  }

  // Decode percent-encoded binary octets without Unicode coercion.
  const output: number[] = [];
  for (let i = 0; i < payload.length; i++) {
    const char = payload[i];
    if (char === "%") {
      const hex = payload.slice(i + 1, i + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) {
        throw new SvgStageError(
          "invalid",
          "decoding",
          "invalid_svg",
          "invalid_percent_escape",
        );
      }
      output.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      const byte = payload.charCodeAt(i);
      if (byte > 127) {
        throw new SvgStageError(
          "invalid",
          "decoding",
          "invalid_svg",
          "non_ascii_binary_data_url",
        );
      }
      output.push(byte);
    }
  }
  return validatedImageBlob(Uint8Array.from(output), format);
}

export function isLocalBlobUrl(value: string): boolean {
  if (value.length > 512) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "blob:" &&
      /^https?:\/\//.test(url.origin) &&
      /^blob:https?:\/\/[^/?#]+\/[0-9a-f-]{36}$/i.test(value)
    );
  } catch {
    return false;
  }
}
