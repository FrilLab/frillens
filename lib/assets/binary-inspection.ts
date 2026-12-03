import type { AssetFormat } from "../../types/asset";
import { loadCore } from "../wasm/loader";
import type { StreamInspection } from "../workers/protocol";
import { isWithinRasterBounds, parseRasterDimensions } from "./dimensions";
import { extendedFormat } from "./extended-formats";
import { imageFormat } from "./local";
import { MAX_MEDIA_BYTES, maxBytesForFormat } from "./resource";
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
  if (!definition || !bytes.length || bytes.length > maxBytesForFormat(format))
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
    blob.size > MAX_MEDIA_BYTES ||
    blob.type === "image/svg+xml"
  )
    return {};
  if (
    !/^(image|audio|video)\//.test(blob.type) &&
    blob.type !== "application/mxf"
  )
    return {};
  const details: BinaryDetails = {};
  signal?.throwIfAborted();
  const header = new Uint8Array(await blob.slice(0, 256 * 1024).arrayBuffer());
  const detected = await detect(header).catch(() => undefined);
  const name = boundedText(detected?.ext);
  if (name) details.detected = name.toUpperCase();
  if (!/^(audio|video)\//.test(blob.type) && blob.type !== "application/mxf") {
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
    return details;
  }
  try {
    const [{ default: createMediaInfo }, { default: wasmUrl }] =
      await Promise.all([
        import("mediainfo.js"),
        import("mediainfo.js/MediaInfoModule.wasm?url"),
      ]);
    const info = await createMediaInfo({
      format: "object",
      coverData: false,
      locateFile: () => wasmUrl,
    });
    try {
      let readBytes = 0;
      let reads = 0;
      const result = await info.analyzeData(blob.size, async (size, offset) => {
        signal?.throwIfAborted();
        if (
          ++reads > 512 ||
          size > 1024 * 1024 ||
          !Number.isSafeInteger(size) ||
          !Number.isSafeInteger(offset) ||
          size < 0 ||
          offset < 0 ||
          offset > blob.size
        )
          throw new Error("invalid chunk");
        const end = Math.min(blob.size, offset + size);
        readBytes += end - offset;
        if (readBytes > MAX_MEDIA_BYTES * 2) throw new Error("analysis budget");
        return new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      });
      const tracks = result.media?.track ?? [];
      const general = tracks.find((track) => track["@type"] === "General");
      const video = tracks.find((track) => track["@type"] === "Video");
      const audio = tracks.find((track) => track["@type"] === "Audio");
      const fields = {
        container: general?.Format,
        videoCodec: video?.Format,
        audioCodec: audio?.Format,
        bitrate: general?.OverallBitRate,
        frameRate: video?.FrameRate,
        sampleRate: audio?.SamplingRate,
        channels: audio?.Channels,
      };
      for (const [key, value] of Object.entries(fields)) {
        const safe = boundedText(value);
        if (safe) details[key as keyof typeof fields] = safe;
      }
    } finally {
      info.close();
    }
  } catch {
    // A parser or codec limitation must not stop ordinary downloads.
  }
  return details;
}
