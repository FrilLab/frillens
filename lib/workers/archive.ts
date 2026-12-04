import { BINARY_CHUNK_BYTES } from "../assets/binary-source";
import { MAX_BATCH_FILES, MAX_FILE_ARCHIVE_BYTES } from "../assets/zip";
import { blobChunks, inspectMediaContainer } from "../wasm/iso";
import { loadCore } from "../wasm/loader";
import type { ArchiveEntry, ArchivePart } from "./protocol";

export const MAX_ARCHIVE_OUTPUT = 25 * 1024 * 1024 + 128 * 1024;

export async function writeArchive(
  entries: ArchiveEntry[] | AsyncIterable<ArchivePart>,
  target: WritableStream<Uint8Array>,
  signal: AbortSignal,
  progress: (bytes: number, total: number) => void,
  fileBacked = false,
) {
  const writer = target.getWriter();
  const cancelled = () => {
    void writer.abort().catch(() => {});
  };
  signal.addEventListener("abort", cancelled, { once: true });
  try {
    const core = await loadCore();
    const archive = new core.ZipArchive(fileBacked);
    try {
      let bytes = 0;
      let processed = 0;
      let lastReport = -Infinity;
      const total = Array.isArray(entries)
        ? entries.reduce((sum, { blob }) => sum + blob.size, 0)
        : MAX_FILE_ARCHIVE_BYTES;
      const outputLimit = fileBacked
        ? MAX_FILE_ARCHIVE_BYTES + 2 * 1024 * 1024
        : MAX_ARCHIVE_OUTPUT;
      let count = 0;
      async function write(chunk: Uint8Array) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > outputLimit) throw new RangeError("archive output");
        await writer.write(chunk);
      }
      const iterator = (async function* () {
        yield* entries;
      })();
      try {
        while (true) {
          const part = await iterator.next();
          if (part.done) break;
          const entry = part.value;
          if (
            ++count > MAX_BATCH_FILES ||
            !entry ||
            !("name" in entry) ||
            typeof entry.name !== "string"
          )
            throw new RangeError("archive input");

          if ("kind" in entry) {
            if (
              !fileBacked ||
              entry.kind !== "media" ||
              !["mp4", "mov", "m4a", "wav", "mp3"].includes(entry.format) ||
              (entry.size !== null &&
                (!Number.isSafeInteger(entry.size) ||
                  entry.size < 1 ||
                  entry.size > total - processed))
            )
              throw new RangeError("archive media");
            await write(
              entry.size === null
                ? archive.begin_unknown(entry.name)
                : archive.begin(entry.name, entry.size, false),
            );
            async function* validateAndWrite() {
              while (true) {
                signal.throwIfAborted();
                const next = await iterator.next();
                if (next.done || !next.value || !("kind" in next.value))
                  throw new Error("missing archive entry end");
                if (next.value.kind === "end") return;
                if (
                  next.value.kind !== "chunk" ||
                  !(next.value.bytes instanceof Uint8Array) ||
                  !next.value.bytes.length ||
                  next.value.bytes.length > BINARY_CHUNK_BYTES
                )
                  throw new RangeError("archive input chunk");
                const chunk = next.value.bytes;
                archive.append(chunk);
                await write(chunk);
                report(chunk.length);
                yield chunk;
              }
            }
            const result = await inspectMediaContainer(
              validateAndWrite(),
              entry.format,
              signal,
            );
            if (
              result.status !== "valid" ||
              (entry.size !== null && result.bytes !== entry.size)
            )
              throw new Error("streamed media validation failed");
          } else {
            if (
              !(entry.blob instanceof Blob) ||
              entry.blob.size > total - processed
            )
              throw new RangeError("archive input");
            const { name, blob } = entry;
            const deflate =
              blob.size > 0 &&
              blob.size <= (fileBacked ? 32 * 1024 * 1024 : 256 * 1024) &&
              /\.(svg|css|json|txt|glsl|wgsl)$/i.test(name);
            await write(archive.begin(name, blob.size, deflate));
            for await (const chunk of blobChunks(blob, signal)) {
              const compressed = archive.append(chunk);
              await write(deflate ? compressed : chunk);
              report(chunk.length);
            }
          }
          await write(archive.end());
        }
      } finally {
        await iterator.return(undefined);
      }
      function report(length: number) {
        processed += length;
        if (performance.now() - lastReport >= 100) {
          lastReport = performance.now();
          progress(processed, total);
        }
      }
      await write(archive.finish());
      await writer.close();
    } finally {
      archive.free();
    }
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", cancelled);
    writer.releaseLock();
  }
}
