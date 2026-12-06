import type { VideoDownloadError } from "../../../types/video";
import {
  createVideoError,
  DEFAULT_VIDEO_BUDGET,
} from "../security/media-policy";

export interface TemporaryMediaHandle {
  jobId: string;
  filename: string;
  write: (chunk: Uint8Array) => Promise<void>;
  getBytesWritten: () => number;
  finalizeToBlob: (mimeType: string) => Promise<Blob>;
  dispose: () => Promise<void>;
}

const OPFS_DIR_NAME = "frillens-video-tmp";

export async function checkStorageQuota(
  requiredBytes = 64 * 1024 * 1024,
): Promise<
  | { ok: true; availableBytes?: number }
  | { ok: false; error: VideoDownloadError }
> {
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.storage &&
      typeof navigator.storage.estimate === "function"
    ) {
      const estimate = await navigator.storage.estimate();
      if (
        typeof estimate.quota === "number" &&
        typeof estimate.usage === "number"
      ) {
        const available = estimate.quota - estimate.usage;
        if (available < requiredBytes) {
          return {
            ok: false,
            error: createVideoError(
              "STORAGE_QUOTA_EXCEEDED",
              `available_${available}`,
            ),
          };
        }
        return { ok: true, availableBytes: available };
      }
    }
  } catch {
    // Storage estimate unavailable; proceed with runtime write checks
  }
  return { ok: true };
}

async function openOpfsDirectory(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
  } catch {
    return null;
  }
}

/**
 * Creates a temporary media store handle backed by OPFS when available,
 * falling back to bounded chunk accumulation in environments without OPFS (e.g. unit tests).
 */
export async function createTemporaryMediaStore(
  jobId: string,
  filename: string,
  maxBytes = DEFAULT_VIDEO_BUDGET.maxTemporaryStorageBytes,
): Promise<TemporaryMediaHandle> {
  const safeName = `${jobId.replace(/[^a-zA-Z0-9_-]/g, "_")}.bin`;
  const dir = await openOpfsDirectory();

  if (dir) {
    try {
      const fileHandle = await dir.getFileHandle(safeName, { create: true });
      const writable = await fileHandle.createWritable();
      let written = 0;
      let closed = false;

      return {
        jobId,
        filename,
        async write(chunk: Uint8Array) {
          if (closed)
            throw createVideoError("DOWNLOAD_INTERRUPTED", "store_closed");
          if (written + chunk.byteLength > maxBytes) {
            throw createVideoError(
              "STORAGE_QUOTA_EXCEEDED",
              "opfs_budget_exceeded",
            );
          }
          try {
            await writable.write(chunk as Uint8Array<ArrayBuffer>);
            written += chunk.byteLength;
          } catch (err) {
            if (
              err instanceof DOMException &&
              err.name === "QuotaExceededError"
            ) {
              throw createVideoError(
                "STORAGE_QUOTA_EXCEEDED",
                "opfs_quota_exceeded",
              );
            }
            throw err;
          }
        },
        getBytesWritten: () => written,
        async finalizeToBlob(mimeType: string) {
          if (!closed) {
            await writable.close();
            closed = true;
          }
          const file = await fileHandle.getFile();
          return file.type === mimeType
            ? file
            : new Blob([file], { type: mimeType });
        },
        async dispose() {
          if (!closed) {
            closed = true;
            await writable.abort().catch(() => {});
          }
          await dir.removeEntry(safeName).catch(() => {});
        },
      };
    } catch {
      // Fall through to memory-bounded store if OPFS writable fails
    }
  }

  // Fallback for Node/jsdom tests or environments without OPFS
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let written = 0;
  let disposed = false;

  return {
    jobId,
    filename,
    async write(chunk: Uint8Array) {
      if (disposed)
        throw createVideoError("DOWNLOAD_INTERRUPTED", "store_disposed");
      if (written + chunk.byteLength > maxBytes) {
        throw createVideoError(
          "STORAGE_QUOTA_EXCEEDED",
          "temp_budget_exceeded",
        );
      }
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      chunks.push(copy);
      written += copy.byteLength;
    },
    getBytesWritten: () => written,
    async finalizeToBlob(mimeType: string) {
      return new Blob(chunks, { type: mimeType });
    },
    async dispose() {
      disposed = true;
      chunks.length = 0;
    },
  };
}

/**
 * Cleans up any leftover expired temporary files in OPFS.
 */
export async function cleanupTemporaryMediaStore(): Promise<number> {
  const dir = await openOpfsDirectory();
  if (!dir) return 0;
  let removed = 0;
  try {
    const entries = (
      dir as unknown as { keys?: () => AsyncIterable<string> }
    ).keys?.();
    if (!entries) return 0;
    for await (const name of entries) {
      await dir.removeEntry(name).catch(() => {});
      removed++;
    }
  } catch {
    // ignore cleanup errors
  }
  return removed;
}
