import type { VideoDownloadError } from "../../../types/video";
import {
  createVideoError,
  DEFAULT_VIDEO_BUDGET,
} from "../security/media-policy";

export interface TemporaryMediaHandle {
  jobId: string;
  filename: string;
  backing: "opfs" | "memory";
  maxBytes: number;
  write: (chunk: Uint8Array) => Promise<void>;
  getBytesWritten: () => number;
  finalizeToBlob: (mimeType: string) => Promise<Blob>;
  dispose: () => Promise<void>;
}

const OPFS_DIR_NAME = "frillens-video-tmp";
const OPFS_SAFETY_MARGIN_BYTES = 64 * 1024 * 1024;
let activeOpfsWrittenBytes = 0;
const TEMP_FILE_PATTERN = /^(?:vdl|live)-[a-zA-Z0-9_-]+\.bin$/;
const lockName = (filename: string) => `frillens-video-tmp:${filename}`;

/** Hold a browser-wide lock until the owning view releases the file. */
async function holdFileLock(filename: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void navigator.locks
      .request(
        lockName(filename),
        () =>
          new Promise<void>((release) => {
            resolve(release);
          }),
      )
      .catch(reject);
  });
}

async function cleanUnlockedFiles(
  dir: FileSystemDirectoryHandle,
): Promise<number> {
  if (!navigator.locks) return 0;
  let removed = 0;
  const entries = (
    dir as unknown as { keys?: () => AsyncIterable<string> }
  ).keys?.();
  if (!entries) return 0;
  for await (const name of entries) {
    if (!TEMP_FILE_PATTERN.test(name)) continue;
    await navigator.locks.request(
      lockName(name),
      { ifAvailable: true },
      async (lock) => {
        if (!lock) return;
        try {
          await dir.removeEntry(name);
          removed++;
        } catch {
          // Already removed or still inaccessible; retry on next recovery.
        }
      },
    );
  }
  return removed;
}

export async function checkStorageQuota(
  requiredBytes = OPFS_SAFETY_MARGIN_BYTES,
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
        const available = Math.max(
          0,
          estimate.quota - estimate.usage - activeOpfsWrittenBytes,
        );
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

async function openOpfsDirectory(
  create = true,
): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR_NAME, { create });
  } catch {
    return null;
  }
}

/**
 * Creates a temporary media store handle backed by OPFS when available,
 * determining OPFS capacity dynamically from actual available storage quota
 * (never an arbitrary 2 GiB total-video ceiling), and falling back to a strict
 * working-memory budget in environments without OPFS.
 */
export async function createTemporaryMediaStore(
  jobId: string,
  filename: string,
  maxOpfsBytes?: number,
  maxMemoryFallbackBytes = DEFAULT_VIDEO_BUDGET.maxInMemoryBufferBytes,
): Promise<TemporaryMediaHandle> {
  const safeName = `vdl-${crypto.randomUUID()}.bin`;
  const dir = await openOpfsDirectory();

  if (dir) {
    await cleanUnlockedFiles(dir).catch(() => {});
    const quotaCheck = await checkStorageQuota(OPFS_SAFETY_MARGIN_BYTES);
    // Known insufficient storage MUST fail explicitly — never convert to Infinity or memory fallback.
    if (!quotaCheck.ok) {
      throw quotaCheck.error;
    }
    const dynamicLimit =
      maxOpfsBytes !== undefined
        ? maxOpfsBytes
        : quotaCheck.availableBytes !== undefined
          ? Math.max(0, quotaCheck.availableBytes - OPFS_SAFETY_MARGIN_BYTES)
          : Number.POSITIVE_INFINITY;

    // Without cross-view locks, safe recovery is impossible; use bounded
    // memory instead of creating a file that could be mistaken for an orphan.
    if (navigator.locks) {
      const releaseLock = await holdFileLock(safeName);
      try {
        const fileHandle = await dir.getFileHandle(safeName, { create: true });
        const writable = await fileHandle.createWritable();
        let written = 0;
        let closed = false;
        let released = false;

        const releaseReservation = () => {
          if (released) return;
          released = true;
          activeOpfsWrittenBytes = Math.max(
            0,
            activeOpfsWrittenBytes - written,
          );
        };

        return {
          jobId,
          filename,
          backing: "opfs",
          maxBytes: dynamicLimit,
          async write(chunk: Uint8Array) {
            if (closed)
              throw createVideoError("DOWNLOAD_INTERRUPTED", "store_closed");
            if (written + chunk.byteLength > dynamicLimit) {
              throw createVideoError(
                "STORAGE_QUOTA_EXCEEDED",
                "opfs_quota_exceeded",
              );
            }
            try {
              await writable.write(chunk as Uint8Array<ArrayBuffer>);
              written += chunk.byteLength;
              activeOpfsWrittenBytes += chunk.byteLength;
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
            releaseReservation();
            try {
              await dir.removeEntry(safeName).catch(() => {});
            } finally {
              releaseLock();
            }
          },
        };
      } catch (err) {
        // Remove partially created OPFS entry; never swallow known quota errors.
        await dir.removeEntry(safeName).catch(() => {});
        releaseLock();
        if (
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code?: unknown }).code === "STORAGE_QUOTA_EXCEEDED"
        ) {
          throw err;
        }
        if (err instanceof DOMException && err.name === "QuotaExceededError") {
          throw createVideoError(
            "STORAGE_QUOTA_EXCEEDED",
            "opfs_quota_exceeded",
          );
        }
      }
    }
  }

  // Strict working-memory fallback for environments without OPFS
  const memBudget =
    maxOpfsBytes !== undefined
      ? Math.min(maxOpfsBytes, maxMemoryFallbackBytes)
      : maxMemoryFallbackBytes;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let written = 0;
  let disposed = false;

  return {
    jobId,
    filename,
    backing: "memory",
    maxBytes: memBudget,
    async write(chunk: Uint8Array) {
      if (disposed)
        throw createVideoError("DOWNLOAD_INTERRUPTED", "store_disposed");
      if (written + chunk.byteLength > memBudget) {
        throw createVideoError(
          "STORAGE_QUOTA_EXCEEDED",
          "memory_fallback_budget_exceeded",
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
  const dir = await openOpfsDirectory(false);
  if (!dir) return 0;
  let removed = 0;
  try {
    removed = await cleanUnlockedFiles(dir);
  } catch {
    // ignore cleanup errors
  }
  return removed;
}
