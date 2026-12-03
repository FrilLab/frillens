import { blobChunks } from "../wasm/iso";
import { loadCore } from "../wasm/loader";
import type { ArchiveEntry } from "./protocol";

export const MAX_ARCHIVE_OUTPUT = 25 * 1024 * 1024 + 128 * 1024;

export async function writeArchive(
  entries: ArchiveEntry[],
  target: WritableStream<Uint8Array>,
  signal: AbortSignal,
  progress: (bytes: number, total: number) => void,
) {
  const writer = target.getWriter();
  const cancelled = () => {
    void writer.abort().catch(() => {});
  };
  signal.addEventListener("abort", cancelled, { once: true });
  try {
    const core = await loadCore();
    const archive = new core.ZipArchive();
    try {
      let bytes = 0;
      let processed = 0;
      let lastReport = -Infinity;
      const total = entries.reduce((sum, { blob }) => sum + blob.size, 0);
      async function write(chunk: Uint8Array) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > MAX_ARCHIVE_OUTPUT) throw new RangeError("archive output");
        await writer.write(chunk);
      }
      for (const { name, blob } of entries) {
        const deflate =
          blob.size > 0 &&
          blob.size <= 256 * 1024 &&
          /\.(svg|css|json|txt|glsl|wgsl)$/i.test(name);
        await write(archive.begin(name, blob.size, deflate));
        for await (const chunk of blobChunks(blob, signal)) {
          const compressed = archive.append(chunk);
          await write(deflate ? compressed : chunk);
          processed += chunk.length;
          if (performance.now() - lastReport >= 100) {
            lastReport = performance.now();
            progress(processed, total);
          }
        }
        await write(archive.end());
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
