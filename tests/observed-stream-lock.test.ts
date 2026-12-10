import { afterEach, expect, it, vi } from "vitest";
import { acquireObservedStreamLock } from "../lib/runtime/observed-stream-lock";

afterEach(() => vi.unstubAllGlobals());

it("shares one document lock and releases only after the owner finishes", async () => {
  const names: string[] = [];
  let tail = Promise.resolve();
  vi.stubGlobal("navigator", {
    locks: {
      request: (
        name: string,
        { signal }: { signal: AbortSignal },
        work: () => Promise<void>,
      ) => {
        names.push(name);
        const next = tail.then(async () => {
          signal.throwIfAborted();
          await work();
        });
        tail = next.catch(() => {});
        return next;
      },
    },
  });
  const first = await acquireObservedStreamLock(
    "document-a",
    new AbortController().signal,
  );
  const entered = vi.fn();
  const second = acquireObservedStreamLock(
    "document-a",
    new AbortController().signal,
  ).then((release) => {
    entered();
    release();
  });
  await Promise.resolve();
  expect(entered).not.toHaveBeenCalled();
  first();
  await second;
  expect(entered).toHaveBeenCalledOnce();
  expect(names).toEqual([
    "frillens-observed-stream:document-a",
    "frillens-observed-stream:document-a",
  ]);
});

it("rejects queued cancellation without acquiring a stream slot", async () => {
  const controller = new AbortController();
  const request = vi.fn(
    async (_name: string, { signal }: { signal: AbortSignal }) => {
      await Promise.resolve();
      signal.throwIfAborted();
    },
  );
  vi.stubGlobal("navigator", { locks: { request } });
  const pending = acquireObservedStreamLock("document-a", controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledOnce();
});
