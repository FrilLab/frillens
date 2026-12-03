import { loadCore } from "./loader";

export const BINARY_CHUNK_BYTES = 1024 * 1024;
export const MAX_STREAM_MEDIA_BYTES = 512 * BINARY_CHUNK_BYTES;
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

export async function inspectIso(
  chunks: AsyncIterable<Uint8Array>,
  quicktime: boolean,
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
  const validator = new core.IsoValidation(quicktime);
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
  for (let offset = 0; offset < blob.size; offset += BINARY_CHUNK_BYTES) {
    signal.throwIfAborted();
    yield new Uint8Array(
      await blob.slice(offset, offset + BINARY_CHUNK_BYTES).arrayBuffer(),
    );
  }
}
