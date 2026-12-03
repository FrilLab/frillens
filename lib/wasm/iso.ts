import { BINARY_CHUNK_BYTES, blobSource } from "../assets/binary-source";
import { loadCore } from "./loader";
export const MAX_STREAM_MEDIA_BYTES = 512 * BINARY_CHUNK_BYTES;
export type StreamMediaFormat = "mp4" | "mov" | "m4a" | "wav" | "mp3";
export type IsoStatus =
  | "valid"
  | "invalid"
  | "incomplete"
  | "limit"
  | "protected"
  | "unavailable";

function statusFor(code: number): IsoStatus {
  return (
    (["valid", "invalid", "incomplete", "limit", "protected"] as const)[code] ??
    "unavailable"
  );
}

export async function inspectMediaContainer(
  chunks: AsyncIterable<Uint8Array>,
  format: StreamMediaFormat,
  signal: AbortSignal,
  progress?: (bytes: number) => void,
): Promise<{ status: IsoStatus; bytes: number }> {
  let core: Awaited<ReturnType<typeof loadCore>>;
  try {
    core = await loadCore();
  } catch {
    return { status: "unavailable", bytes: 0 };
  }
  signal.throwIfAborted();
  const validator =
    format === "wav"
      ? new core.WaveValidation()
      : format === "mp3"
        ? new core.Mp3Validation()
        : new core.IsoValidation(format === "mov");
  let bytes = 0;
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (
        chunk.byteLength > BINARY_CHUNK_BYTES ||
        bytes > MAX_STREAM_MEDIA_BYTES
      )
        return { status: "limit", bytes };
      const status = statusFor(validator.push(chunk));
      if (status !== "valid") return { status, bytes };
      progress?.(bytes);
    }
    return { status: statusFor(validator.finish()), bytes };
  } finally {
    validator.free();
  }
}

export async function* blobChunks(blob: Blob, signal: AbortSignal) {
  const source = blobSource(blob);
  for (let offset = 0; offset < source.size; offset += BINARY_CHUNK_BYTES) {
    yield await source.read(offset, BINARY_CHUNK_BYTES, signal);
  }
}
