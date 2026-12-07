import type { ImageFormat } from "../../types/asset";
import { base64Bytes } from "./base64";
import { validatedRasterBlob } from "./dimensions";
import { MAX_ASSET_BYTES } from "./resource";
import { matchesRasterSignature, sniffImageFormat } from "./signatures";
import { decodeSvgContent } from "./svg/parse";
import {
  prepareSvgPipelineFromBytes,
  prepareSvgPipelineFromContent,
} from "./svg/preview";
import { type SvgPipelineResult, SvgStageError } from "./svg/types";

export { matchesRasterSignature, sniffImageFormat };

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
    const binary = base64Bytes(compact);
    if (binary.length === 0 || binary.length > maxBytes) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "decoded_oversize",
      );
    }
    return binary;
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
  if (format === "svg") {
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
    return createSvgPipelineFromBytes(bytes).previewBlob;
  }
  return validatedRasterBlob(bytes, format);
}
