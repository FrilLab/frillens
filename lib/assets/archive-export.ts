import { assetWorker } from "../workers/client";
import type { ArchiveEntry } from "../workers/protocol";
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
  );
}

export async function buildZipPart(
  entries: ArchiveEntry[],
  signal?: AbortSignal,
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
  );
  return new Blob(chunks, { type: "application/zip" });
}

export async function chooseArchiveDestination() {
  const picker = (
    window as Window & {
      showSaveFilePicker?: (options: {
        suggestedName: string;
        types: { accept: Record<string, string[]> }[];
      }) => Promise<FileSystemFileHandle>;
    }
  ).showSaveFilePicker;
  if (!picker || typeof Worker === "undefined") return null;
  try {
    return await picker.call(window, {
      suggestedName: "frillens-assets.zip",
      types: [{ accept: { "application/zip": [".zip"] } }],
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError")
      return null;
    throw error;
  }
}

export async function saveArchiveToFile(
  entries: ArchiveEntry[],
  destination: FileSystemFileHandle,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const file = await destination.createWritable();
  try {
    await writeAssetArchive(
      entries,
      new WritableStream({
        write(chunk) {
          signal.throwIfAborted();
          return file.write(chunk as Uint8Array<ArrayBuffer>);
        },
      }),
      signal,
    );
    signal.throwIfAborted();
    await file.close();
  } catch (error) {
    await file.abort().catch(() => {});
    throw error;
  }
}
