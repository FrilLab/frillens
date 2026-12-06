import type {
  Asset,
  AssetFormat,
  PreviewState,
  ValidationStage,
} from "../../types/asset";
import { assetTrust } from "./asset-trust";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import { extendedFormat } from "./extended-formats";
import {
  MAX_ASSET_BYTES,
  MAX_MEDIA_BYTES,
  MAX_MODEL_BYTES,
  MAX_TEXTURE_BUFFER_BYTES,
} from "./resource";

/**
 * Operation-specific safety ceilings. Complete-body buffering limits choose
 * an acquisition strategy rather than blanket-rejecting larger assets.
 */
export const OPERATION_CEILINGS = {
  /** Bounded prefix read for header/signature/dimension inspection. */
  headerPrefixBytes: 256 * 1024,
  /** Maximum bytes per chunk across binary sources and extension messaging. */
  chunkBytes: BINARY_CHUNK_BYTES,
  /** Maximum complete-body read for in-memory raster/texture/font/SVG buffers. */
  completeAssetBufferBytes: MAX_ASSET_BYTES,
  /** Maximum complete-body read for in-memory model buffers. */
  completeModelBufferBytes: MAX_MODEL_BYTES,
  /** Maximum complete-body read for in-memory specialized texture buffers (HDR/KTX2). */
  completeTextureBufferBytes: MAX_TEXTURE_BUFFER_BYTES,
  /** Maximum complete-body read for in-memory media buffers. */
  completeMediaBufferBytes: MAX_MEDIA_BYTES,
  /** Maximum source bytes for streaming/worker texture inspection (HDR/KTX2). */
  textureInspectStreamBytes: 64 * 1024 * 1024,
  /** Maximum source bytes for streaming container validation (ISO/WAV/MP3/raster). */
  streamValidationBytes: 512 * 1024 * 1024,
  /** Maximum GLB container size for bounded range/prefix metadata inspection. */
  glbMetadataBytes: 256 * 1024 * 1024,
  /** Maximum GLB JSON chunk size. */
  glbJsonBytes: 2 * 1024 * 1024,
  /** Automatic visible thumbnail source cap. */
  autoThumbnailSourceBytes: MAX_ASSET_BYTES,
  /** Maximum decoded raster pixels for full-frame raster inspection. */
  maxDecodedRasterPixels: 40_000_000,
  /** Maximum single raster axis dimension. */
  maxRasterDimension: 16_384,
  /** Maximum interactive 2D/HDR inspector decoded pixel buffer. */
  maxTextureInspectorPixels: 2_000_000,
} as const;

export type AcquisitionStrategy =
  | "complete"
  | "range"
  | "stream"
  | "prefix"
  | "native_only";

const STREAM_VALIDATABLE_FORMATS = new Set<AssetFormat>([
  "mp4",
  "mov",
  "m4a",
  "wav",
  "mp3",
  "png",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "hdr",
]);

const PREFIX_INSPECTABLE_FORMATS = new Set<AssetFormat>([
  "png",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "ico",
  "ktx2",
  "hdr",
  "glb",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "mp4",
  "mov",
  "m4a",
  "webm",
  "wav",
  "mp3",
  "ogg",
  "flac",
]);

export function completeBufferLimitForFormat(format: AssetFormat): number {
  if (format === "glb" || format === "gltf") {
    return OPERATION_CEILINGS.completeModelBufferBytes;
  }
  if (
    format === "mp4" ||
    format === "webm" ||
    format === "mov" ||
    format === "mp3" ||
    format === "wav" ||
    format === "m4a" ||
    format === "ogg" ||
    format === "flac"
  ) {
    return OPERATION_CEILINGS.completeMediaBufferBytes;
  }
  const extended = extendedFormat(format);
  if (extended && extended.category !== "image") {
    return OPERATION_CEILINGS.completeMediaBufferBytes;
  }
  return OPERATION_CEILINGS.completeAssetBufferBytes;
}

export function supportsStreamingValidation(format: AssetFormat): boolean {
  return STREAM_VALIDATABLE_FORMATS.has(format);
}

export function supportsPrefixInspection(format: AssetFormat): boolean {
  return PREFIX_INSPECTABLE_FORMATS.has(format);
}

/**
 * Selects an acquisition strategy for an asset without blanket-rejecting
 * assets that exceed complete-body buffering limits.
 */
export function selectAcquisitionStrategy(
  asset: Pick<Asset, "format" | "size" | "observedSize" | "mediaStatus">,
): AcquisitionStrategy {
  if (
    asset.mediaStatus === "protected" ||
    asset.mediaStatus === "stream_manifest"
  ) {
    return "native_only";
  }
  const knownBytes = asset.size ?? asset.observedSize ?? null;
  const completeLimit = completeBufferLimitForFormat(asset.format);
  if (knownBytes !== null && knownBytes > 0 && knownBytes <= completeLimit) {
    return "complete";
  }
  if (asset.format === "glb") {
    return "range";
  }
  if (supportsStreamingValidation(asset.format)) {
    return "stream";
  }
  if (supportsPrefixInspection(asset.format)) {
    return "prefix";
  }
  if (knownBytes === null) {
    return "complete";
  }
  return "native_only";
}

/**
 * Derives an accurate validation stage from asset state so attempted work
 * never stays stuck in "not_checked", while header/container checks never
 * imply complete payload validation.
 */
export function deriveValidationStage(asset: Asset): ValidationStage {
  if (asset.validationStage) return asset.validationStage;
  if (asset.status === "loading") return "checking";
  if (asset.diagnostic) {
    const { status, reason } = asset.diagnostic;
    if (reason === "session_budget_exceeded") return "budget_exceeded";
    if (reason === "aborted" || reason === "cancelled") return "cancelled";
    if (
      status === "invalid_svg" ||
      reason === "signature_mismatch" ||
      reason === "unexpected_mime" ||
      reason === "unsupported_mime" ||
      reason === "corrupt_payload"
    ) {
      return "invalid";
    }
    if (
      reason === "unrecognized_image_format" ||
      reason === "unsupported_image_format" ||
      reason === "unsupported_or_incomplete_media_container"
    ) {
      return "unsupported";
    }
    if (status === "source_unavailable") return "source_unavailable";
  }
  if (asset.advancedMetadata) {
    if (asset.advancedMetadata.kind === "model") {
      if (asset.advancedMetadata.coverage === "structural") {
        return "container_validated";
      }
      if (
        asset.advancedMetadata.coverage === "metadata_only" ||
        asset.advancedMetadata.coverage === "prefix_only" ||
        asset.advancedMetadata.coverage === "incomplete_dependencies"
      ) {
        return "header_inspected";
      }
      return "unsupported";
    }
    if (asset.advancedMetadata.coverage === "validated_payload") {
      return "payload_validated";
    }
    if (asset.advancedMetadata.coverage === "header_only") {
      return "header_inspected";
    }
    if (asset.advancedMetadata.coverage === "truncated") {
      return "invalid";
    }
    return "unsupported";
  }
  if (asset.status === "source_unavailable") return "source_unavailable";
  if (
    asset.status === "ready" &&
    asset.formatConfidence === "confirmed" &&
    asset.format !== "unknown" &&
    !extendedFormat(asset.format) &&
    assetTrust(asset) === "verified"
  ) {
    return "payload_validated";
  }
  if (asset.status === "ready" && extendedFormat(asset.format)) {
    return "header_inspected";
  }
  if (asset.dimensions || asset.observedSize) {
    return "header_inspected";
  }
  return "not_checked";
}

export function derivePreviewState(asset: Asset): PreviewState {
  if (asset.previewState) return asset.previewState;
  if (asset.advancedThumbnailStatus === "checking") {
    return { status: "checking" };
  }
  if (asset.advancedThumbnailStatus === "limit") {
    return { status: "budget_exceeded", reason: "budget_exceeded" };
  }
  if (asset.advancedThumbnailStatus === "rendering_failed") {
    return { status: "unavailable", reason: "invalid_content" };
  }
  if (asset.advancedThumbnailStatus === "unavailable") {
    return { status: "unavailable", reason: "unreadable_source" };
  }
  return { status: "ready" };
}
