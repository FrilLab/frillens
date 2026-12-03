import { MAX_STREAM_MEDIA_BYTES } from "../wasm/iso";
import { assetWorker } from "../workers/client";
import { BINARY_CHUNK_BYTES, streamChunks } from "./binary-source";
import { withFileDestination } from "./file-destination";

export type StreamMediaFormat = "mp4" | "mov" | "m4a" | "wav";

export function inspectMediaStream(
  stream: ReadableStream<Uint8Array>,
  format: StreamMediaFormat,
  size: number | null,
  signal: AbortSignal,
  progress: (bytes: number, total: number) => void,
  destination?: FileSystemFileHandle,
) {
  const inspect = (input: ReadableStream<Uint8Array>) =>
    assetWorker.run(
      { operation: "media.stream", stream: input, format, size },
      signal,
      progress,
    );
  if (!destination) return inspect(stream);
  return withFileDestination(destination, signal, async (write) => {
    const staged = streamChunks(stream, signal);
    let bytes = 0;
    const input = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const chunk = await staged.next();
          if (chunk.done) {
            controller.close();
            return;
          }
          bytes += chunk.value.byteLength;
          if (
            chunk.value.byteLength > BINARY_CHUNK_BYTES ||
            bytes > MAX_STREAM_MEDIA_BYTES
          )
            throw new RangeError("media bytes");
          // The same immutable byte sequence goes to the temporary destination and validator.
          await write(chunk.value as Uint8Array<ArrayBuffer>);
          controller.enqueue(chunk.value);
        },
        async cancel() {
          await staged.return(undefined);
        },
      },
      { highWaterMark: 0 },
    );
    try {
      const value = await inspect(input);
      return {
        value,
        commit: value.status === "valid" && value.bytes === bytes,
      };
    } finally {
      await staged.return(undefined);
    }
  });
}
