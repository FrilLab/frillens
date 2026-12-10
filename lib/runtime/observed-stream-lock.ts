/**
 * The inspected document has one isolated-world stream slot. Extension views
 * must share admission before opening it, including manual model previews.
 * The separate Worker OPFS lock remains authoritative for disk usage.
 */
export function acquireObservedStreamLock(
  documentId: string,
  signal: AbortSignal,
): Promise<() => void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const held = navigator.locks.request(
      `frillens-observed-stream:${documentId}`,
      { signal },
      async () => {
        signal.throwIfAborted();
        await new Promise<void>((release) => resolve(release));
      },
    );
    // Reject a cancelled queued acquisition rather than opening another stream.
    void held.catch(reject);
  });
}
