import type { AssetFormat } from "../../types/asset";
import { loadCore } from "../wasm/loader";
import type { StreamInspection } from "../workers/protocol";
import { isWithinRasterBounds, parseRasterDimensions } from "./dimensions";
import { extendedFormat } from "./extended-formats";
import { imageFormat } from "./local";
import { maxBytesForFormat } from "./resource";
import { SvgStageError } from "./svg/types";

export interface BinaryDetails {
  structure?: StreamInspection;
  bitDepth?: number;
  alpha?: boolean;
  animated?: boolean;
  frames?: number;
  srgb?: boolean;
  rgba8Bytes?: number;
  detected?: string;
  container?: string;
  videoCodec?: string;
  audioCodec?: string;
  bitrate?: string;
  frameRate?: string;
  sampleRate?: string;
  channels?: string;
}

async function detect(bytes: Uint8Array) {
  const { FileTypeParser } = await import("file-type");
  return new FileTypeParser().fromBuffer(bytes);
}

/** Extended formats are never promoted to Verified by magic bytes alone. */
export async function inspectExtendedBytes(
  bytes: Uint8Array<ArrayBuffer>,
  format: AssetFormat,
): Promise<Blob> {
  const definition = extendedFormat(format);
  if (
    !definition ||
    definition.category !== "image" ||
    !bytes.length ||
    bytes.length > maxBytesForFormat(format)
  )
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "missing_response_body",
    );
  const detected = await detect(bytes).catch(() => undefined);
  if (!detected)
    throw new SvgStageError(
      "unavailable",
      "mime_classification",
      "source_unavailable",
      "unrecognized_image_format",
    );
  if (!definition.signatures.includes(detected.ext))
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "signature_mismatch",
    );
  return new Blob([bytes], { type: definition.mime });
}

function boundedText(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).slice(0, 100);
  return text || undefined;
}

/** User-opened detail only. No new URL fetch, cover art or external parser code. */
export async function inspectBinaryDetails(
  blob: Blob,
  signal?: AbortSignal,
): Promise<BinaryDetails> {
  if (
    !blob.size ||
    !blob.type.startsWith("image/") ||
    blob.type === "image/svg+xml"
  )
    return {};
  const details: BinaryDetails = {};
  signal?.throwIfAborted();
  const header = new Uint8Array(await blob.slice(0, 256 * 1024).arrayBuffer());
  const detected = await detect(header).catch(() => undefined);
  signal?.throwIfAborted();
  const name = boundedText(detected?.ext);
  if (name) details.detected = name.toUpperCase();
  const format = imageFormat(blob.type);
  if (!format || format === "svg") return details;
  const dimensions = parseRasterDimensions(header, format);
  if (dimensions && isWithinRasterBounds(dimensions)) {
    details.rgba8Bytes = dimensions.width * dimensions.height * 4;
    if (
      dimensions.animated === true ||
      (blob.size === header.length && dimensions.animated === false)
    )
      details.animated = dimensions.animated;
  }
  if (format === "png" || format === "jpeg" || format === "webp") {
    const core = await loadCore().catch(() => null);
    const result = core?.raster_header(header);
    if (result?.length === 4) {
      const [depth, alpha, frames, srgb] = result;
      if (depth) details.bitDepth = depth;
      if (alpha === 0 || alpha === 1) details.alpha = alpha === 1;
      if (frames) details.frames = frames;
      if (srgb) details.srgb = true;
    }
  }
  signal?.throwIfAborted();
  return details;
}
