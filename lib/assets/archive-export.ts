import { assetWorker } from "../workers/client";
import type { ArchiveEntry, ArchivePart } from "../workers/protocol";
import {
  chooseFileDestination,
  supportsFileDestination,
  withFileDestination,
} from "./file-destination";
import {
  createAssetZip,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  safeZipName,
} from "./zip";

export const MAX_ARCHIVE_OUTPUT = MAX_BATCH_BYTES + 128 * 1024;

export async function writeAssetArchive(
  entries: ArchiveEntry[],
  output: WritableStream<Uint8Array>,
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void,
) {
  if (
    !entries.length ||
    entries.length > MAX_BATCH_FILES ||
    entries.reduce((total, { blob }) => total + blob.size, 0) > MAX_BATCH_BYTES
  )
    throw new RangeError("archive input");
  const names = new Set<string>();
  await assetWorker.run(
    {
      operation: "archive.write",
      entries: entries.map(({ name, blob }) => ({
        name: safeZipName(name, names),
        blob,
      })),
      output,
    },
    signal,
    onProgress,
  );
}

export async function buildZipPart(
  entries: ArchiveEntry[],
  signal?: AbortSignal,
  onProgress?: (completed: number, total: number) => void,
) {
  if (typeof Worker === "undefined") {
    // Non-extension callers retain the existing synchronous ZIP32 implementation.
    return createAssetZip(
      await Promise.all(
        entries.map(async ({ name, blob }) => ({
          name,
          bytes: new Uint8Array(await blob.arrayBuffer()),
        })),
      ),
    );
  }
  const chunks: Blob[] = [];
  let bytes = 0;
  await writeAssetArchive(
    entries,
    new WritableStream({
      write(chunk) {
        signal?.throwIfAborted();
        bytes += chunk.byteLength;
        if (bytes > MAX_ARCHIVE_OUTPUT) throw new RangeError("archive output");
        chunks.push(new Blob([chunk as Uint8Array<ArrayBuffer>]));
      },
    }),
    signal,
    onProgress,
  );
  return new Blob(chunks, { type: "application/zip" });
}

export function chooseArchiveDestination(name = "frillens-assets.zip") {
  return supportsFileDestination()
    ? chooseFileDestination(name, {
        "application/zip": [".zip"],
      })
    : null;
}

export async function saveArchiveToFile(
  entries: AsyncIterable<ArchivePart>,
  destination: FileSystemFileHandle,
  signal: AbortSignal,
  onProgress?: (completed: number, total: number) => void,
) {
  const names = new Set<string>();
  const source = entries[Symbol.asyncIterator]();
  await withFileDestination(destination, signal, async (write) => {
    const stream = new ReadableStream<ArchivePart>(
      {
        async pull(controller) {
          signal.throwIfAborted();
          const entry = await source.next();
          if (entry.done) controller.close();
          else {
            if ("kind" in entry.value || !(entry.value.blob instanceof Blob))
              throw new Error("invalid archive entry");
            controller.enqueue({
              ...entry.value,
              name: safeZipName(entry.value.name, names),
            });
          }
        },
        async cancel() {
          await source.return?.();
        },
      },
      { highWaterMark: 0 },
    );
    try {
      const value = await assetWorker.run(
        {
          operation: "archive.stream",
          entries: stream,
          output: new WritableStream({
            write: (chunk) => write(chunk as Uint8Array<ArrayBuffer>),
          }),
        },
        signal,
        onProgress,
      );
      if (!value) throw new Error("archive not finalized");
      return { value, commit: true };
    } finally {
      await source.return?.();
    }
  });
}
