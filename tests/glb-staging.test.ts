import { afterEach, describe, expect, it, vi } from "vitest";
import { withStagedGlb } from "../lib/assets/glb-staging";

function fixture() {
  const bytes = new Uint8Array(24);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, 4, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.set(new TextEncoder().encode("{}  "), 20);
  return bytes;
}

function stream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 7));
      controller.enqueue(bytes.slice(7));
      controller.close();
    },
  });
}

function storage() {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const writer = {
    write: vi.fn(async (chunk: Uint8Array) => {
      parts.push(new Uint8Array(chunk));
    }),
    close: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  };
  const directory = {
    entries: async function* () {},
    getFileHandle: vi.fn(async () => ({
      createWritable: async () => writer,
      getFile: async () => new File(parts, "test.glb"),
    })),
    removeEntry: vi.fn(async () => {}),
  };
  const estimate = vi.fn(async () => ({
    usage: 0,
    quota: 1024 * 1024 * 1024,
  }));
  vi.stubGlobal("navigator", {
    locks: {
      request: async (
        _name: string,
        _opts: unknown,
        work: () => Promise<unknown>,
      ) => work(),
    },
    storage: {
      estimate,
      getDirectory: async () => ({
        getDirectoryHandle: async () => directory,
      }),
    },
  });
  return { writer, directory, estimate };
}

describe("GLB temporary staging", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accepts a split header, checks exact bytes and removes the file", async () => {
    const { writer, directory } = storage();
    const bytes = fixture();
    const checked = await withStagedGlb(
      stream(bytes),
      new AbortController().signal,
      async (file) => new Uint8Array(await file.arrayBuffer()),
      undefined,
      bytes.length,
    );
    expect(checked).toEqual(bytes);
    expect(writer.close).toHaveBeenCalledOnce();
    expect(writer.abort).not.toHaveBeenCalled();
    expect(directory.removeEntry).toHaveBeenCalledOnce();
  });

  it("rejects a declared file when the disk budget is insufficient", async () => {
    const { writer, directory, estimate } = storage();
    estimate.mockResolvedValue({ usage: 1000, quota: 1030 });
    await expect(
      withStagedGlb(
        stream(fixture()),
        new AbortController().signal,
        vi.fn(),
        undefined,
        24,
      ),
    ).rejects.toThrow("GLB storage budget");
    expect(directory.getFileHandle).not.toHaveBeenCalled();
    expect(writer.write).not.toHaveBeenCalled();
  });

  it("rejects truncated input before handing a file to the validator", async () => {
    const { writer, directory } = storage();
    const work = vi.fn();
    await expect(
      withStagedGlb(
        stream(fixture().slice(0, 20)),
        new AbortController().signal,
        work,
      ),
    ).rejects.toThrow("GLB incomplete stream");
    expect(work).not.toHaveBeenCalled();
    expect(writer.close).not.toHaveBeenCalled();
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(directory.removeEntry).toHaveBeenCalledOnce();
  });

  it("rejects trailing bytes and mismatched response length", async () => {
    const { writer, directory } = storage();
    const bytes = new Uint8Array(28);
    bytes.set(fixture());
    const work = vi.fn();
    await expect(
      withStagedGlb(stream(bytes), new AbortController().signal, work),
    ).rejects.toThrow("GLB excess bytes");
    await expect(
      withStagedGlb(
        stream(fixture()),
        new AbortController().signal,
        work,
        undefined,
        28,
      ),
    ).rejects.toThrow("GLB invalid header");
    expect(work).not.toHaveBeenCalled();
    expect(writer.abort).toHaveBeenCalledTimes(2);
    expect(directory.removeEntry).toHaveBeenCalledTimes(2);
  });
});
