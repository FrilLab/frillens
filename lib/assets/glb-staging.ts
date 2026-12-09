import { MAX_GLB_CONTAINER_BYTES } from "../wasm/glb";
import { BINARY_CHUNK_BYTES, streamChunks } from "./binary-source";
import { acquireGlbGeometryThumbnail, sampleGlbRanges } from "./glb-range";
import { sampleStaticGlbPreview } from "./glb-sampled-preview";
import { modelRenderAdmission } from "./model";

const STAGING_DIRECTORY = "frillens-glb-staging-v1";
const STALE_MS = 10 * 60 * 1000;

type IterableDirectory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

async function stagingDirectory() {
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle(STAGING_DIRECTORY, {
    create: true,
  });
  // A forcibly terminated Worker might not run finally. Reap only our old
  // staging files; active jobs have a shorter hard deadline.
  try {
    for await (const [name, handle] of (
      directory as IterableDirectory
    ).entries()) {
      if (!/^glb-[a-f0-9-]{36}\.tmp$/.test(name) || handle.kind !== "file")
        continue;
      const file = await (handle as FileSystemFileHandle).getFile();
      if (Date.now() - file.lastModified > STALE_MS)
        await directory.removeEntry(name).catch(() => {});
    }
  } catch {
    // Cleanup is best-effort. It must not block the current inspection.
  }
  return directory;
}

export async function withStagedGlb<T>(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  work: (file: File) => Promise<T>,
  progress?: (completed: number, total: number) => void,
  expectedSize: number | null = null,
): Promise<T> {
  signal.throwIfAborted();
  const directory = await stagingDirectory();
  const name = `glb-${crypto.randomUUID()}.tmp`;
  let writer: FileSystemWritableFileStream | undefined;
  let committed = false;
  try {
    const handle = await directory.getFileHandle(name, { create: true });
    writer = await handle.createWritable();
    const header = new Uint8Array(12);
    let total = 0;
    let declared: number | null = null;
    for await (const chunk of streamChunks(stream, signal)) {
      if (chunk.length === 0) throw new Error("GLB empty chunk");
      if (total < header.length) {
        header.set(chunk.subarray(0, header.length - total), total);
      }
      total += chunk.length;
      if (declared === null && total >= header.length) {
        const view = new DataView(header.buffer);
        declared = view.getUint32(8, true);
        if (
          view.getUint32(0, true) !== 0x46546c67 ||
          view.getUint32(4, true) !== 2 ||
          declared < 20 ||
          declared > MAX_GLB_CONTAINER_BYTES ||
          declared % 4 !== 0 ||
          (expectedSize !== null && declared !== expectedSize)
        )
          throw new Error("GLB invalid header");
      }
      if (declared !== null && total > declared)
        throw new Error("GLB excess bytes");
      // Copy only the bounded chunk, never materialize the whole model.
      await writer.write(new Uint8Array(chunk));
      signal.throwIfAborted();
      progress?.(total, declared ?? expectedSize ?? 0);
    }
    if (declared === null || total !== declared)
      throw new Error("GLB incomplete stream");
    signal.throwIfAborted();
    await writer.close();
    committed = true;
    const file = await handle.getFile();
    if (file.size !== total) throw new Error("GLB staging length mismatch");
    signal.throwIfAborted();
    return await work(file);
  } finally {
    if (!committed) await writer?.abort().catch(() => {});
    await directory.removeEntry(name).catch(() => {});
  }
}

/** Geometry-only preview from the same local immutable response. No ETag
 * or CORS-exposed range headers are needed for local file slices.
 */
export async function localGlbGeometry(file: Blob, signal: AbortSignal) {
  const fetchRange = async (start: number, length: number) => {
    signal.throwIfAborted();
    if (length > BINARY_CHUNK_BYTES || start + length > file.size) {
      return null;
    }
    const bytes = new Uint8Array(
      await file.slice(start, start + length).arrayBuffer(),
    );
    signal.throwIfAborted();
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return { tag: '"local-snapshot"', total: file.size, body: btoa(binary) };
  };
  const sample = await sampleGlbRanges(fetchRange, signal);
  const acquire = (reduced: boolean) =>
    acquireGlbGeometryThumbnail(fetchRange, signal, undefined, sample, {
      local: true,
      reduced,
    });
  try {
    const result = await acquire(false);
    const admission = modelRenderAdmission(
      new Uint8Array(await result.blob.arrayBuffer()),
      "glb",
      true,
    );
    signal.throwIfAborted();
    if (admission.allowed || admission.reason !== "budget") return result.blob;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof RangeError)) throw error;
  }
  try {
    const reduced = await acquire(true);
    const admission = modelRenderAdmission(
      new Uint8Array(await reduced.blob.arrayBuffer()),
      "glb",
      true,
    );
    signal.throwIfAborted();
    if (admission.allowed || admission.reason !== "budget") return reduced.blob;
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof RangeError)) throw error;
  }
  return sampleStaticGlbPreview(file, sample, signal);
}
