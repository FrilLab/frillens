import { afterEach, expect, it, vi } from "vitest";
import { inspectMediaStream } from "../lib/assets/stream-media";
import { assetWorker } from "../lib/workers/client";
import type { Job } from "../lib/workers/protocol";

afterEach(() => vi.restoreAllMocks());

function destination() {
  const file = {
    write: vi.fn(async (_chunk: Uint8Array) => {}),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  return {
    file,
    handle: {
      createWritable: async () => file,
    } as unknown as FileSystemFileHandle,
  };
}

function simulateWorker(status: "valid" | "incomplete") {
  vi.spyOn(assetWorker, "run").mockImplementation(async (job: Job) => {
    if (job.operation !== "media.stream") throw new Error("unexpected job");
    const reader = job.stream.getReader();
    let bytes = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      expect(part.value[0]).toBe(bytes / (1024 * 1024));
      bytes += part.value.byteLength;
    }
    return { scope: "container", status, bytes };
  });
}

it.each(["valid", "incomplete"] as const)(
  "only commits the original 50 MiB byte sequence after a %s verdict",
  async (status) => {
    simulateWorker(status);
    const { file, handle } = destination();
    let parts = 0;
    const input = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (parts === 50) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(1024 * 1024);
        chunk[0] = parts++;
        controller.enqueue(chunk);
      },
    });
    const result = await inspectMediaStream(
      input,
      "mp4",
      50 * 1024 * 1024,
      new AbortController().signal,
      () => {},
      handle,
    );
    expect(result).toMatchObject({ status, bytes: 50 * 1024 * 1024 });
    expect(file.write).toHaveBeenCalledTimes(50);
    expect(file.close).toHaveBeenCalledTimes(status === "valid" ? 1 : 0);
    expect(file.abort).toHaveBeenCalledTimes(status === "valid" ? 0 : 1);
  },
);
