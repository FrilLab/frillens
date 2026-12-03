type SavePicker = (options: {
  suggestedName: string;
  types?: { accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

function picker() {
  return (window as Window & { showSaveFilePicker?: SavePicker })
    .showSaveFilePicker;
}

export function supportsFileDestination() {
  return typeof Worker !== "undefined" && typeof picker() === "function";
}

export async function chooseFileDestination(
  suggestedName: string,
  accept?: Record<string, string[]>,
) {
  const choose = picker();
  if (!choose) return null;
  try {
    return await choose.call(window, {
      suggestedName,
      ...(accept ? { types: [{ accept }] } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError")
      return null;
    throw error;
  }
}

export async function withFileDestination<T>(
  destination: FileSystemFileHandle,
  signal: AbortSignal,
  work: (
    write: (chunk: Uint8Array<ArrayBuffer>) => Promise<void>,
  ) => Promise<{ value: T; commit: boolean }>,
): Promise<T> {
  signal.throwIfAborted();
  const file = await destination.createWritable();
  let committed = false;
  try {
    const result = await work(async (chunk) => {
      signal.throwIfAborted();
      await file.write(chunk);
      signal.throwIfAborted();
    });
    signal.throwIfAborted();
    if (result.commit) {
      await file.close();
      committed = true;
    }
    return result.value;
  } finally {
    if (!committed) await file.abort().catch(() => {});
  }
}
