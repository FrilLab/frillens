import type { AssetFormat } from "../../types/asset";
import { parseRasterDimensions } from "../assets/dimensions";
import { imageFormat } from "../assets/local";
import { sanitizeLeafFilename } from "../assets/resource";
import { isRasterFormat, matchesRasterSignature } from "../assets/signatures";

export const RASTER_EXPORT_PIXELS = 12_000_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_DIMENSION = 16_384;

export const rasterExportFormats = {
  png: { mime: "image/png", suffix: "png", label: "PNG" },
  jpeg: { mime: "image/jpeg", suffix: "jpg", label: "JPEG" },
  webp: { mime: "image/webp", suffix: "webp", label: "WebP" },
} as const;

export type RasterExportFormat = keyof typeof rasterExportFormats;
export type RasterSize = { width: number; height: number };
export type RasterExportPhase = "idle" | "processing" | "settling";

export type RasterExportHandle = {
  readonly signal: AbortSignal;
  readonly token: symbol;
  cancel(): void;
  release(): void;
};

/**
 * Separates logical cancellation (aborting an in-flight export immediately)
 * from physical processing completion (releasing the exclusive slot only after
 * native decode/encode promises settle and temporary resources are freed).
 */
export function createRasterExportSlot(
  onPhaseChange?: (phase: RasterExportPhase) => void,
) {
  let active: {
    token: symbol;
    controller: AbortController;
    phase: Exclude<RasterExportPhase, "idle">;
  } | null = null;

  function notify(phase: RasterExportPhase) {
    onPhaseChange?.(phase);
  }

  return {
    get phase(): RasterExportPhase {
      return active?.phase ?? "idle";
    },
    get busy(): boolean {
      return active !== null;
    },
    acquire(): RasterExportHandle | null {
      if (active) return null;
      const token = Symbol("raster-export");
      const controller = new AbortController();
      active = { token, controller, phase: "processing" };
      notify("processing");
      return {
        signal: controller.signal,
        token,
        cancel() {
          if (active?.token !== token) return;
          controller.abort();
          if (active.phase !== "settling") {
            active.phase = "settling";
            notify("settling");
          }
        },
        release() {
          if (active?.token !== token) return;
          active = null;
          notify("idle");
        },
      };
    },
    cancelActive() {
      if (!active) return;
      active.controller.abort();
      if (active.phase !== "settling") {
        active.phase = "settling";
        notify("settling");
      }
    },
  };
}

export type RasterExportSlot = ReturnType<typeof createRasterExportSlot>;

function supportedSize({ width, height }: RasterSize) {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_DIMENSION &&
    height <= MAX_DIMENSION &&
    width * height <= RASTER_EXPORT_PIXELS
  );
}

export function canExportRaster(
  format: AssetFormat,
  animated: boolean | undefined,
  size: RasterSize,
) {
  return (
    isRasterFormat(format) &&
    supportedSize(size) &&
    (format === "jpeg" ||
      format === "bmp" ||
      format === "ico" ||
      animated === false)
  );
}

export function rasterExportSize(source: RasterSize, output: RasterSize) {
  return (
    supportedSize(source) &&
    supportedSize(output) &&
    output.width <= source.width &&
    output.height <= source.height
  );
}

export function rasterExportFilename(
  name: string,
  format: RasterExportFormat,
  size: RasterSize,
) {
  const stem = sanitizeLeafFilename(name)
    .replace(/\.[^.]+$/, "")
    .slice(0, 72);
  return `${stem || "image"}-${size.width}x${size.height}.${rasterExportFormats[format].suffix}`;
}

export async function encodeRasterExport(
  source: Blob,
  original: RasterSize,
  output: RasterSize,
  format: RasterExportFormat,
  quality: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (
    !Object.hasOwn(rasterExportFormats, format) ||
    !rasterExportSize(original, output) ||
    !source.size ||
    (format !== "png" &&
      (!Number.isFinite(quality) || quality < 0 || quality > 1))
  )
    throw new Error("Raster export settings are unavailable");

  const inputFormat = imageFormat(source.type);
  const bytes = new Uint8Array(
    await source.slice(0, Math.min(source.size, 256 * 1024)).arrayBuffer(),
  );
  signal.throwIfAborted();
  if (
    !inputFormat ||
    inputFormat === "svg" ||
    !matchesRasterSignature(bytes, inputFormat)
  )
    throw new Error("Raster export source format");
  const header = parseRasterDimensions(bytes, inputFormat);
  if (
    !header ||
    !canExportRaster(inputFormat, header.animated, header) ||
    (inputFormat !== "ico" &&
      inputFormat !== "jpeg" &&
      (header.width !== original.width || header.height !== original.height))
  )
    throw new Error("Raster export source dimensions");

  if (inputFormat === "jpeg") {
    const end = new Uint8Array(await source.slice(-2).arrayBuffer());
    signal.throwIfAborted();
    if (end[0] !== 0xff || end[1] !== 0xd9)
      throw new Error("Truncated JPEG source");
  }
  const canvas = new OffscreenCanvas(output.width, output.height);
  try {
    const bitmap = await createImageBitmap(source, {
      imageOrientation: "from-image",
    });
    try {
      signal.throwIfAborted();
      if (bitmap.width !== original.width || bitmap.height !== original.height)
        throw new Error("Raster export decoded dimensions");
      const context = canvas.getContext("2d", { alpha: format !== "jpeg" });
      if (!context) throw new Error("Canvas unavailable");
      if (format === "jpeg") {
        context.fillStyle = "#fff";
        context.fillRect(0, 0, output.width, output.height);
      }
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, output.width, output.height);
    } finally {
      bitmap.close();
    }

    const { mime } = rasterExportFormats[format];
    const encoded = await canvas.convertToBlob({
      type: mime,
      ...(format === "png" ? {} : { quality }),
    });
    signal.throwIfAborted();
    if (encoded.size > MAX_OUTPUT_BYTES)
      throw new RangeError("Raster export output size limit");
    if (
      encoded.type !== mime ||
      !encoded.size ||
      !matchesRasterSignature(
        new Uint8Array(await encoded.slice(0, 12).arrayBuffer()),
        format,
      )
    )
      throw new Error("Raster encoder output unavailable");
    signal.throwIfAborted();
    return encoded;
  } finally {
    canvas.width = canvas.height = 0;
  }
}
