import { expect, it, vi } from "vitest";
import {
  BINARY_CHUNK_BYTES,
  blobSource,
  streamChunks,
} from "../lib/assets/binary-source";

it("reads a bounded Blob slice and rejects invalid offsets and cancellation", async () => {
  const source = blobSource(new Blob(["abcd"]));
  expect([...(await source.read(1, 2))]).toEqual([98, 99]);
  await expect(source.read(0, BINARY_CHUNK_BYTES + 1)).rejects.toThrow(
    RangeError,
  );
  await expect(source.read(Number.MAX_SAFE_INTEGER, 1)).rejects.toThrow(
    RangeError,
  );
  await expect(source.read(0, 1, AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
});

it("applies backpressure and releases a cancelled reader", async () => {
  const cancel = vi.fn();
  const pull = vi.fn(
    (controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array([1]));
    },
  );
  const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  const operation = new AbortController();
  const chunks = streamChunks(stream, operation.signal);
  await chunks.next();
  expect(pull).toHaveBeenCalledTimes(1);
  operation.abort();
  await expect(chunks.next()).rejects.toMatchObject({ name: "AbortError" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(stream.locked).toBe(false);
});

it("streams a selected same-origin response in bounded chunks and rejects partial content", async () => {
  const { observedResourceChunk } = await import(
    "../lib/assets/observed-stream"
  );
  vi.stubGlobal("location", { origin: "https://example.test" });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  const size = BINARY_CHUNK_BYTES + 3;
  const body = new ReadableStream({
    type: "bytes",
    start(controller) {
      controller.enqueue(new Uint8Array(size).fill(17));
      controller.close();
    },
  });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(body, {
        headers: {
          "content-length": String(size),
          "content-type": "video/mp4",
        },
      }),
    )
    .mockResolvedValueOnce(new Response("part", { status: 206 }));
  vi.stubGlobal("fetch", fetch);
  const request = (action: "open" | "read" | "close") =>
    observedResourceChunk(
      "test",
      action,
      "https://example.test/a.mp4",
      "https://example.test",
      "video/mp4",
      size,
    );
  try {
    expect(await request("open")).toEqual({ size, mime: "video/mp4" });
    const first = await request("read");
    expect(atob(first.body ?? "").length).toBe(BINARY_CHUNK_BYTES);
    const second = await request("read");
    expect(second.done).toBe(true);
    expect(atob(second.body ?? "")).toBe("\x11\x11\x11");
    expect(await request("open")).toEqual({ reason: "incomplete" });
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      credentials: "omit",
      redirect: "error",
      mode: "same-origin",
    });
  } finally {
    await request("close");
    vi.unstubAllGlobals();
  }
});

it("sniffs only eligible local Blob response types without a DOM format hint", async () => {
  const { observedResourceChunk } = await import(
    "../lib/assets/observed-stream"
  );
  const origin = "https://example.test";
  const url = "blob:https://example.test/binary";
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(new Blob(["abc"], { type: "video/mp4" })),
    )
    .mockResolvedValueOnce(
      new Response(new Blob(["abc"], { type: "video/webm" })),
    );
  vi.stubGlobal("location", { origin });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(
      observedResourceChunk("blob", "open", url, origin, null, 5),
    ).resolves.toEqual({ size: null, mime: "video/mp4" });
    await observedResourceChunk("blob", "close", url, origin, null, 5);
    await expect(
      observedResourceChunk("blob", "open", url, origin, null, 5),
    ).resolves.toEqual({ reason: "unavailable" });
  } finally {
    await observedResourceChunk("blob", "close", url, origin, null, 5);
    vi.unstubAllGlobals();
  }
});
