export const BINARY_CHUNK_BYTES = 1024 * 1024;

export function blobSource(blob: Blob) {
  return {
    size: blob.size,
    async read(offset: number, length: number, signal?: AbortSignal) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > blob.size ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > BINARY_CHUNK_BYTES
      )
        throw new RangeError("binary read");
      signal?.throwIfAborted();
      const chunk = new Uint8Array(
        await blob.slice(offset, offset + length).arrayBuffer(),
      );
      signal?.throwIfAborted();
      return chunk;
    },
  };
}

export async function* readStream<T>(
  stream: ReadableStream<T>,
  signal: AbortSignal,
) {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      yield value;
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function* streamChunks(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
) {
  for await (const value of readStream(stream, signal)) {
    if (!(value instanceof Uint8Array) || value.byteLength > BINARY_CHUNK_BYTES)
      throw new RangeError("binary chunk");
    yield value;
  }
}
