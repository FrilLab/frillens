const DIRECTORY = "frillens-glb-staging-v1";
const LOCK = "frillens-glb-staging-budget-v1";
const MAX_STAGING_BYTES = 0xffffffff;
const HEADROOM = 64 * 1024 * 1024;

type IterableDirectory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

/** Web Locks are origin-wide, including across separate extension views and
 * workers. A terminated worker releases its lock; the next owner reaps debris.
 */
async function cleanDirectory(directory: FileSystemDirectoryHandle) {
  for await (const [name, handle] of (
    directory as IterableDirectory
  ).entries()) {
    if (
      /^(?:glb|raster)-[a-f0-9-]{36}\.tmp$/.test(name) &&
      handle.kind === "file"
    )
      await directory.removeEntry(name).catch(() => {});
  }
}

async function directory() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIRECTORY, { create: true });
}

export async function withGlbStorageBudget<T>(
  signal: AbortSignal,
  work: (dir: FileSystemDirectoryHandle, limit: number) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  // No unlocked fallback: separate views would otherwise oversubscribe disk.
  return navigator.locks.request(LOCK, { signal }, async () => {
    signal.throwIfAborted();
    const dir = await directory();
    await cleanDirectory(dir);
    const { usage, quota } = await navigator.storage.estimate();
    signal.throwIfAborted();
    if (
      typeof usage !== "number" ||
      typeof quota !== "number" ||
      !Number.isFinite(usage) ||
      !Number.isFinite(quota) ||
      usage < 0 ||
      quota <= usage
    )
      throw new RangeError("GLB storage budget unavailable");
    // Retain free quota and allow for the temporary writable-file copy.
    const free = Math.max(0, quota - usage - Math.min(HEADROOM, quota / 10));
    const limit = Math.min(MAX_STAGING_BYTES, Math.floor(free / 2));
    if (limit < 20) throw new RangeError("GLB storage budget");
    return work(dir, limit);
  });
}

/** Startup cleanup shares the exact staging lock for GLB and raster files. */
export async function cleanAbandonedGlbFiles(): Promise<void> {
  await navigator.locks.request(LOCK, { ifAvailable: true }, async (lock) => {
    if (lock) await cleanDirectory(await directory());
  });
}
