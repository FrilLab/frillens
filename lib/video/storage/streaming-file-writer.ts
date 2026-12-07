import { createVideoError } from "../security/media-policy";
import {
  createTemporaryMediaStore,
  type TemporaryMediaHandle,
} from "./temporary-media-store";

export interface StreamingMediaSink {
  write: (chunk: Uint8Array) => Promise<void>;
  getBytesWritten: () => number;
  /** Commits output. Returns a Blob when backed by OPFS/memory, or null when written directly to a user-chosen file. */
  commit: (mimeType: string) => Promise<Blob | null>;
  abort: () => Promise<void>;
  /** Releases temporary OPFS/memory backing AFTER browser download completes or fails. */
  cleanup?: () => Promise<void>;
}

/**
 * Creates a streaming output sink that writes directly to a user-selected
 * FileSystemFileHandle when provided (true O(1) memory, zero-copy to disk),
 * or falls back to an OPFS-backed TemporaryMediaStore.
 */
export async function createStreamingMediaSink(options: {
  jobId: string;
  filename: string;
  fileHandle?: FileSystemFileHandle | undefined;
}): Promise<StreamingMediaSink> {
  if (options.fileHandle) {
    const writable = await options.fileHandle.createWritable();
    let written = 0;
    let settled = false;
    return {
      async write(chunk: Uint8Array) {
        if (settled)
          throw createVideoError("DOWNLOAD_INTERRUPTED", "writer_closed");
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
              "disk_quota_exceeded",
            );
          }
          throw err;
        }
      },
      getBytesWritten: () => written,
      async commit() {
        if (settled) return null;
        try {
          await writable.close();
          settled = true;
          return null;
        } catch (err) {
          settled = true;
          await writable.abort().catch(() => {});
          throw err;
        }
      },
      async abort() {
        if (!settled) {
          settled = true;
          await writable.abort().catch(() => {});
        }
      },
      async cleanup() {
        if (!settled) {
          settled = true;
          await writable.abort().catch(() => {});
        }
      },
    };
  }

  const store: TemporaryMediaHandle = await createTemporaryMediaStore(
    options.jobId,
    options.filename,
  );
  let settled = false;
  let cleaned = false;

  const disposeOnce = async () => {
    if (cleaned) return;
    cleaned = true;
    await store.dispose();
  };

  return {
    write: (chunk) => store.write(chunk),
    getBytesWritten: () => store.getBytesWritten(),
    async commit(mimeType: string) {
      try {
        const blob = await store.finalizeToBlob(mimeType);
        settled = true;
        return blob;
      } catch (err) {
        settled = true;
        await disposeOnce();
        throw err;
      }
    },
    async abort() {
      if (!settled) {
        settled = true;
        await disposeOnce();
      }
    },
    async cleanup() {
      settled = true;
      await disposeOnce();
    },
  };
}
