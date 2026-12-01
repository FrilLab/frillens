import type { ImageFormat } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import { decodeAssetBytes, validatedImageBlob } from "./content";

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
    throw new Error("oversize");
  }
  const comma = value.indexOf(",");
  if (comma < 0) throw new Error("invalid");
  const header = value.slice(5, comma);
  const parts = header.toLowerCase().split(";");
  const format = imageFormat(parts[0] ?? "");
  if (!format) throw new Error("unsupported");
  const params = parts.slice(1);
  if (params.some((p) => p !== "base64" && p !== "charset=utf-8")) {
    throw new Error("unsupported");
  }
  const payload = value.slice(comma + 1);
  if (params.includes("base64")) {
    return validatedImageBlob(
      decodeAssetBytes(decodeURIComponent(payload), "base64", format),
      format,
    );
  }
  // Decode percent-encoded binary octets without Unicode coercion.
  const output: number[] = [];
  for (let i = 0; i < payload.length; i++) {
    const char = payload[i];
    if (char === "%") {
      const hex = payload.slice(i + 1, i + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error("invalid");
      output.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      const byte = payload.charCodeAt(i);
      if (byte > 127) throw new Error("invalid");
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
