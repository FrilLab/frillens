import { BINARY_CHUNK_BYTES } from "../assets/binary-source";
import { loadCore } from "./loader";

export type BinaryValidationStatus =
  | "valid"
  | "invalid"
  | "incomplete"
  | "limit"
  | "protected"
  | "unavailable";

export type StreamRasterFormat = "png" | "jpeg" | "webp" | "gif" | "avif";

const FORMAT_CODES: Record<StreamRasterFormat, number> = {
  png: 0,
  jpeg: 1,
  webp: 2,
  gif: 3,
  avif: 4,
};

export interface StreamRasterResult {
  status: BinaryValidationStatus;
  bytes: number;
  width: number;
  height: number;
  frames: number;
  bitDepth: number;
  alpha: boolean | null;
  decodedBytesEstimate: number;
}

export interface StreamHdrPreviewResult {
  status: BinaryValidationStatus;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  pixels: Float32Array;
  encoding?: string;
  orientation?: string;
}

export interface StreamHdrInspectResult {
  status: BinaryValidationStatus;
  width: number;
  height: number;
  encoding: string;
  orientation: string;
}

export interface Ktx2PrefixInfo {
  vkFormat: number;
  width: number;
  height: number;
  depth: number;
  layers: number;
  faces: number;
  levels: number;
  supercompression: number;
  compressedBytes: number;
  decodedRgbaEstimate: number;
}

function statusFor(code: number): BinaryValidationStatus {
  return (
    (["valid", "invalid", "incomplete", "limit", "protected"] as const)[code] ??
    "unavailable"
  );
}

function combineU64(lo: number, hi: number): number {
  return hi * 2 ** 32 + lo;
}

export async function inspectRasterStream(
  chunks: AsyncIterable<Uint8Array>,
  format: StreamRasterFormat,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<StreamRasterResult> {
  const empty: StreamRasterResult = {
    status: "unavailable",
    bytes: 0,
    width: 0,
    height: 0,
    frames: 0,
    bitDepth: 0,
    alpha: null,
    decodedBytesEstimate: 0,
  };
  let core: Awaited<ReturnType<typeof loadCore>>;
  try {
    core = await loadCore();
  } catch {
    return empty;
  }
  signal.throwIfAborted();
  const validator = new core.RasterStreamValidation(FORMAT_CODES[format]);
  let bytes = 0;
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (
        chunk.byteLength > BINARY_CHUNK_BYTES ||
        (maxBytes !== undefined && bytes > maxBytes)
      ) {
        return { ...empty, status: "limit", bytes };
      }
      const status = statusFor(validator.push(chunk));
      if (status !== "valid") {
        return { ...empty, status, bytes };
      }
    }
    const status = statusFor(validator.finish());
    const meta = validator.meta();
    return {
      status,
      bytes,
      width: meta[0] ?? 0,
      height: meta[1] ?? 0,
      frames: meta[2] ?? 0,
      bitDepth: meta[3] ?? 0,
      alpha: meta[4] === 0 ? false : meta[4] === 1 ? true : null,
      decodedBytesEstimate: combineU64(meta[5] ?? 0, meta[6] ?? 0),
    };
  } finally {
    validator.free();
  }
}

export async function decodeHdrStream(
  chunks: AsyncIterable<Uint8Array>,
  targetWidth: number,
  targetHeight: number,
  signal: AbortSignal,
): Promise<StreamHdrPreviewResult | null> {
  let core: Awaited<ReturnType<typeof loadCore>>;
  try {
    core = await loadCore();
  } catch (error) {
    console.warn("[frillens:wasm] decodeHdrStream unavailable:", error);
    return null;
  }
  signal.throwIfAborted();
  const decoder = new core.HdrStreamDecoder(targetWidth, targetHeight);
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      const status = statusFor(decoder.push(chunk));
      if (status !== "valid") {
        return {
          status,
          sourceWidth: 0,
          sourceHeight: 0,
          width: 0,
          height: 0,
          pixels: new Float32Array(0),
        };
      }
    }
    const status = statusFor(decoder.finish());
    const dims = decoder.dimensions();
    const encoding = decoder.format();
    const orientation = decoder.orientation();
    if (status !== "valid" || dims.length < 4) {
      return {
        status,
        sourceWidth: dims[0] ?? 0,
        sourceHeight: dims[1] ?? 0,
        width: 0,
        height: 0,
        pixels: new Float32Array(0),
        ...(encoding ? { encoding } : {}),
        ...(orientation ? { orientation } : {}),
      };
    }
    const pixels = decoder.take_pixels();
    return {
      status,
      sourceWidth: dims[0] ?? 0,
      sourceHeight: dims[1] ?? 0,
      width: dims[2] ?? 0,
      height: dims[3] ?? 0,
      pixels,
      ...(encoding ? { encoding } : {}),
      ...(orientation ? { orientation } : {}),
    };
  } finally {
    decoder.free();
  }
}

export async function inspectHdrStream(
  chunks: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): Promise<StreamHdrInspectResult | null> {
  let core: Awaited<ReturnType<typeof loadCore>>;
  try {
    core = await loadCore();
  } catch (error) {
    console.warn("[frillens:wasm] inspectHdrStream unavailable:", error);
    return null;
  }
  signal.throwIfAborted();
  const decoder = new core.HdrStreamDecoder(1, 1);
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      const status = statusFor(decoder.push(chunk));
      if (status !== "valid") {
        const dims = decoder.dimensions();
        return {
          status,
          width: dims[0] ?? 0,
          height: dims[1] ?? 0,
          encoding: decoder.format(),
          orientation: decoder.orientation(),
        };
      }
    }
    const status = statusFor(decoder.finish());
    const dims = decoder.dimensions();
    return {
      status,
      width: dims[0] ?? 0,
      height: dims[1] ?? 0,
      encoding: decoder.format(),
      orientation: decoder.orientation(),
    };
  } finally {
    decoder.free();
  }
}

export async function inspectKtx2PrefixWasm(
  bytes: Uint8Array,
  totalFileLen: number,
  signal: AbortSignal,
): Promise<Ktx2PrefixInfo | null> {
  let core: Awaited<ReturnType<typeof loadCore>>;
  try {
    core = await loadCore();
  } catch {
    return null;
  }
  signal.throwIfAborted();
  const out = core.inspect_ktx2_prefix(bytes, totalFileLen);
  if (out.length < 12) return null;
  return {
    vkFormat: out[0] ?? 0,
    width: out[1] ?? 0,
    height: out[2] ?? 0,
    depth: out[3] ?? 1,
    layers: out[4] ?? 1,
    faces: out[5] ?? 1,
    levels: out[6] ?? 1,
    supercompression: out[7] ?? 0,
    compressedBytes: combineU64(out[8] ?? 0, out[9] ?? 0),
    decodedRgbaEstimate: combineU64(out[10] ?? 0, out[11] ?? 0),
  };
}
