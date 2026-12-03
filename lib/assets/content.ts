import type { ImageFormat } from "../../types/asset";
import { isWithinRasterBounds, parseRasterDimensions } from "./dimensions";
import { MAX_ASSET_BYTES } from "./resource";
import { matchesRasterSignature, sniffImageFormat } from "./signatures";
import { decodeSvgContent } from "./svg/parse";
import {
  prepareSvgPipelineFromBytes,
  prepareSvgPipelineFromContent,
} from "./svg/preview";
import { type SvgPipelineResult, SvgStageError } from "./svg/types";

export { matchesRasterSignature, sniffImageFormat };

const MIME: Record<ImageFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/vnd.microsoft.icon",
};

export function decodeAssetBytes(
  content: string,
  encoding: string,
  format: ImageFormat,
  maxBytes = MAX_ASSET_BYTES,
): Uint8Array<ArrayBuffer> {
  if (typeof content !== "string" || content.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "missing_response_body",
    );
  }
  if (format === "svg") {
    return decodeSvgContent(content, encoding, maxBytes).bytes;
  }
  if (encoding === "base64") {
    const compact = content.replace(/\s+/g, "");
    if (compact.length > Math.ceil(maxBytes / 3) * 4) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "base64_oversize",
      );
    }
    const binary = atob(compact);
    if (binary.length === 0 || binary.length > maxBytes) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "decoded_oversize",
      );
    }
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  throw new SvgStageError(
    "unsupported",
    "decoding",
    "invalid_svg",
    "unsupported_encoding",
  );
}

export function createSvgPipeline(
  content: string,
  encoding: string,
  maxBytes: number = MAX_ASSET_BYTES,
): SvgPipelineResult {
  return prepareSvgPipelineFromContent(content, encoding, maxBytes);
}

export function createSvgPipelineFromBytes(
  bytes: Uint8Array<ArrayBuffer>,
  maxBytes: number = MAX_ASSET_BYTES,
): SvgPipelineResult {
  return prepareSvgPipelineFromBytes(bytes, maxBytes);
}

export function createAssetBlob(
  content: string,
  encoding: string,
  format: ImageFormat,
): Blob {
  if (format === "svg") {
    return createSvgPipeline(content, encoding).previewBlob;
  }
  return validatedImageBlob(
    decodeAssetBytes(content, encoding, format),
    format,
  );
}

export function validatedImageBlob(
  bytes: Uint8Array<ArrayBuffer>,
  format: ImageFormat,
): Blob {
  if (bytes.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "empty_response",
    );
  }
  if (bytes.length > MAX_ASSET_BYTES) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "source_bytes_exceeded",
    );
  }
  if (format === "svg") {
    return createSvgPipelineFromBytes(bytes).previewBlob;
  }
  if (!matchesRasterSignature(bytes, format)) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "signature_mismatch",
    );
  }
  const dims = parseRasterDimensions(bytes, format);
  if (!dims && (format === "bmp" || format === "ico")) {
    throw new SvgStageError(
      "invalid",
      "decoding",
      "invalid_svg",
      "invalid_raster_header",
    );
  }
  if (dims && !isWithinRasterBounds(dims)) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "raster_dimensions_exceeded",
    );
  }
  return new Blob([bytes], { type: MIME[format] });
}
