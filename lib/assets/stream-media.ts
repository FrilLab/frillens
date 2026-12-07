import type { Asset } from "../../types/asset";
import type { QuickOperationRequest } from "../runtime/quick-operation";
import type { StreamMediaFormat } from "../wasm/iso";
import { assetWorker } from "../workers/client";
import { BINARY_CHUNK_BYTES, streamChunks } from "./binary-source";
import { withFileDestination } from "./file-destination";
import { displayAssetSize } from "./metadata";
import { MAX_MEDIA_BYTES } from "./resource";

export function mediaOperation(
  asset: Asset,
  operation: "media-inspect" | "media-save",
): QuickOperationRequest {
  return {
    operation,
    assetIds: [asset.id],
    knownBytes: displayAssetSize(asset) ?? 0,
    needsFile: operation === "media-save",
  };
}

export function streamMediaFormat(
  format: Asset["format"],
): StreamMediaFormat | null {
  return format === "mp4" ||
    format === "mov" ||
    format === "m4a" ||
    format === "wav" ||
    format === "mp3"
    ? format
    : null;
}

/** Advisory size only selects the acquisition path; actual bytes are checked at EOF. */
export function largeMediaRoute(asset: Asset): "body" | "stream" | "original" {
  const size = asset.size ?? asset.observedSize ?? null;
  if (asset.category !== "video" && asset.category !== "audio") return "body";
  if (
    (size !== null && size > MAX_MEDIA_BYTES) ||
    asset.status === "size_limit_exceeded"
  ) {
    return streamMediaFormat(asset.format) ||
      (asset.format === "unknown" && asset.sources.includes("blob"))
      ? "stream"
      : "original";
  }
  return "body";
}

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
          if (chunk.value.byteLength > BINARY_CHUNK_BYTES)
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
