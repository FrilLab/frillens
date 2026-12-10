import { streamChunks } from "../assets/binary-source";
import {
  type DiskRasterPreview,
  MAX_DISK_RASTER_BYTES,
  MAX_DISK_RASTER_PREVIEW_BYTES,
  reducedRasterSize,
} from "../assets/raster-preview-policy";
import { SESSION_BUDGETS } from "../runtime/budget";
import { withGlbStorageBudget } from "../runtime/opfs-budget";
import { inspectRasterStream, type StreamRasterFormat } from "../wasm/raster";

/** Stage and validate each identical chunk, then decode only the committed
 * file while its origin-wide storage lock is held. Never return the file.
 */
export async function diskRasterPreview(
  stream: ReadableStream<Uint8Array>,
  format: StreamRasterFormat,
  expectedSize: number | null,
  edge: number,
  signal: AbortSignal,
): Promise<DiskRasterPreview> {
  return withGlbStorageBudget(signal, async (directory, quota) => {
    const limit = Math.min(quota, MAX_DISK_RASTER_BYTES);
    if (expectedSize !== null && expectedSize > limit)
      throw new RangeError("raster storage budget");
    const name = `raster-${crypto.randomUUID()}.tmp`;
    let writer: FileSystemWritableFileStream | undefined;
    let committed = false;
    try {
      const handle = await directory.getFileHandle(name, { create: true });
      const output = await handle.createWritable();
      writer = output;
      let total = 0;
      async function* stage() {
        for await (const chunk of streamChunks(stream, signal)) {
          total += chunk.byteLength;
          if (total > limit || (expectedSize !== null && total > expectedSize))
            throw new RangeError("raster storage budget");
          const bytes = new Uint8Array(chunk);
          await output.write(bytes);
          signal.throwIfAborted();
          yield bytes;
        }
      }
      const result = await inspectRasterStream(stage(), format, signal, limit);
      if (
        result.status !== "valid" ||
        result.bytes !== total ||
        !total ||
        (expectedSize !== null && total !== expectedSize) ||
        result.width < 1 ||
        result.height < 1 ||
        result.width > SESSION_BUDGETS.maxRasterDimension ||
        result.height > SESSION_BUDGETS.maxRasterDimension ||
        result.width * result.height > SESSION_BUDGETS.maxDecodedPixels ||
        result.decodedBytesEstimate > SESSION_BUDGETS.maxDecodedPixels * 4
      )
        throw new Error("raster preview validation failed");
      signal.throwIfAborted();
      await output.close();
      committed = true;
      const file = await handle.getFile();
      if (file.size !== total)
        throw new Error("raster staging length mismatch");
      signal.throwIfAborted();
      const target = reducedRasterSize(result.width, result.height, edge);
      const bitmap = await createImageBitmap(
        file.slice(0, file.size, `image/${format}`),
        {
          resizeWidth: target.width,
          resizeHeight: target.height,
          resizeQuality: "medium",
          imageOrientation: "none",
        },
      );
      try {
        signal.throwIfAborted();
        if (bitmap.width !== target.width || bitmap.height !== target.height)
          throw new Error("raster preview dimensions");
        const canvas = new OffscreenCanvas(target.width, target.height);
        try {
          const context = canvas.getContext("2d");
          if (!context) throw new Error("raster preview canvas unavailable");
          context.drawImage(bitmap, 0, 0);
          const blob = await canvas.convertToBlob({ type: "image/png" });
          signal.throwIfAborted();
          if (
            blob.type !== "image/png" ||
            !blob.size ||
            blob.size > MAX_DISK_RASTER_PREVIEW_BYTES
          )
            throw new RangeError("raster preview output budget");
          return {
            blob,
            sourceBytes: total,
            sourceWidth: result.width,
            sourceHeight: result.height,
            frames: result.frames,
            previewWidth: target.width,
            previewHeight: target.height,
          };
        } finally {
          canvas.width = 1;
          canvas.height = 1;
        }
      } finally {
        bitmap.close();
      }
    } finally {
      if (!committed) await writer?.abort().catch(() => {});
      await directory.removeEntry(name).catch(() => {});
    }
  });
}
