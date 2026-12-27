import { withGlbStorageBudget } from "../runtime/opfs-budget";
import { MAX_GLB_CONTAINER_BYTES } from "../wasm/glb";
import { BINARY_CHUNK_BYTES, streamChunks } from "./binary-source";
import { acquireGlbGeometryThumbnail, sampleGlbRanges } from "./glb-range";
import { sampleStaticGlbPreview } from "./glb-sampled-preview";
import { simplifyStaticGlb } from "./glb-simplify";
import { modelRenderAdmission } from "./model";

export async function withStagedGlb<T>(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  work: (file: File) => Promise<T>,
  progress?: (completed: number, total: number) => void,
  expectedSize: number | null = null,
): Promise<T> {
  signal.throwIfAborted();
  return withGlbStorageBudget(signal, async (directory, limit) => {
    if (expectedSize !== null && expectedSize > limit)
      throw new RangeError("GLB storage budget");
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
            declared > limit ||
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
  });
}

/** Geometry-only preview from the same local immutable response. No ETag
 * or CORS-exposed range headers are needed for local file slices.
 */
export async function localGlbGeometry(
  file: Blob,
  signal: AbortSignal,
  progress?: (completed: number, total: number) => void,
) {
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
  try {
    return await simplifyStaticGlb(file, signal, progress);
  } catch {
    // Sampling accepts layouts the simplifier does not.
    signal.throwIfAborted();
  }
  return sampleStaticGlbPreview(file, sample, signal);
}
