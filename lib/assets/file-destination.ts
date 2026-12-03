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

export class FileDestinationError extends Error {
  constructor(
    readonly stage: "create" | "write" | "commit",
    cause: unknown,
  ) {
    super(stage, { cause });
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
  const file = await destination.createWritable().catch((cause: unknown) => {
    throw new FileDestinationError("create", cause);
  });
  let writeError: FileDestinationError | undefined;
  let committed = false;
  try {
    const result = await work(async (chunk) => {
      signal.throwIfAborted();
      try {
        await file.write(chunk);
      } catch (cause) {
        writeError = new FileDestinationError("write", cause);
        throw writeError;
      }
      signal.throwIfAborted();
    });
    if (writeError) throw writeError;
    signal.throwIfAborted();
    if (result.commit) {
      await file.close().catch((cause: unknown) => {
        throw new FileDestinationError("commit", cause);
      });
      committed = true;
    }
    return result.value;
  } catch (error) {
    throw writeError ?? error;
  } finally {
    if (!committed) await file.abort().catch(() => {});
  }
}
