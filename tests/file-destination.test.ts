import { afterEach, expect, it, vi } from "vitest";
import {
  chooseFileDestination,
  withFileDestination,
} from "../lib/assets/file-destination";

function destination() {
  const file = {
    write: vi.fn(async (_bytes: Uint8Array) => undefined),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const createWritable = vi.fn(async () => file);
  const handle = { createWritable } as unknown as FileSystemFileHandle;
  return { file, handle, createWritable };
}

it.each(["create", "write", "commit"] as const)(
  "reports %s failures as output errors and rolls back a pending file",
  async (stage) => {
    const { file, handle, createWritable } = destination();
    const reason = new DOMException("destination fault", "InvalidStateError");
    if (stage === "create") createWritable.mockRejectedValueOnce(reason);
    if (stage === "write") file.write.mockRejectedValueOnce(reason);
    if (stage === "commit") file.close.mockRejectedValueOnce(reason);
    const result = withFileDestination(
      handle,
      new AbortController().signal,
      async (write) => {
        try {
          await write(new Uint8Array([3]));
        } catch {
          throw new Error("worker disconnected");
        }
        return { value: true, commit: true };
      },
    );
    await expect(result).rejects.toMatchObject({ stage, cause: reason });
    expect(file.abort).toHaveBeenCalledTimes(stage === "create" ? 0 : 1);
    expect(file.close).toHaveBeenCalledTimes(stage === "commit" ? 1 : 0);
  },
);

it("aborts if the originating view closes before commit", async () => {
  const { file, handle } = destination();
  const cancellation = new AbortController();
  await expect(
    withFileDestination(handle, cancellation.signal, async (write) => {
      await write(new Uint8Array([7]));
      cancellation.abort();
      return { value: true, commit: true };
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(file.close).not.toHaveBeenCalled();
  expect(file.abort).toHaveBeenCalledOnce();
});

afterEach(() => vi.unstubAllGlobals());

it("invokes the save picker synchronously and preserves explicit cancellation", async () => {
  const error = new DOMException("cancelled", "AbortError");
  const choose = vi.fn().mockRejectedValue(error);
  const window = { showSaveFilePicker: choose };
  vi.stubGlobal("window", window);
  const pending = chooseFileDestination("assets.zip", {
    "application/zip": [".zip"],
  });
  expect(choose).toHaveBeenCalledWith({
    suggestedName: "assets.zip",
    types: [{ accept: { "application/zip": [".zip"] } }],
  });
  expect(choose.mock.contexts[0]).toBe(window);
  await expect(pending).rejects.toBe(error);
});
