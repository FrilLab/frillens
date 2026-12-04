import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createThumbnailQueue,
  createThumbnailStore,
  MAX_THUMBNAIL_BYTES,
  MAX_THUMBNAIL_CACHE_BYTES,
} from "../lib/assets/thumbnail-queue";

const png = (size = 8) =>
  new Blob([new Uint8Array(size)], { type: "image/png" });
afterEach(() => vi.restoreAllMocks());

describe("view thumbnail lane", () => {
  it("deduplicates across mounts and waits for cancelled decoders to settle", async () => {
    const queue = createThumbnailQueue();
    let finish = () => {};
    const font = vi.fn(async (signal: AbortSignal) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      expect(signal.aborted).toBe(true);
    });
    const model = vi.fn(async () => {});
    const texture = vi.fn(async () => {});
    const cancel = queue.enqueue("font", font);
    expect(queue.enqueue("font", font)).toBeUndefined();
    queue.enqueue("model", model)?.();
    queue.enqueue("texture", texture);
    await vi.waitFor(() => expect(font).toHaveBeenCalledOnce());
    cancel?.();
    expect(texture).not.toHaveBeenCalled();
    finish();
    await queue.whenIdle();
    expect(model).not.toHaveBeenCalled();
    expect(texture).toHaveBeenCalledOnce();
  });

  it("ignores a late PNG after clearing the originating document", async () => {
    const store = createThumbnailStore();
    let finish = () => {};
    const render = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return png();
    });
    const create = vi.spyOn(URL, "createObjectURL");
    store.request("1:0:glb", render);
    await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
    store.clear();
    finish();
    await store.whenIdle();
    expect(create).not.toHaveBeenCalled();
    expect(store.get("1:0:glb")).toBe("");
  });
});

describe("view thumbnail cache", () => {
  it("uses scoped keys and evicts URL entries on revision replacement", async () => {
    const store = createThumbnailStore();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const render = vi.fn(async () => png());
    const notify = vi.fn();
    const unsubscribe = store.subscribe("document:1:0", notify);
    store.request("document:1:0", render);
    await store.whenIdle();
    const url = store.get("document:1:0");
    store.request("document:1:0", render);
    expect(store.get("document:1:0")).toBe(url);
    expect(render).toHaveBeenCalledOnce();
    store.retain(new Set(["document:1:1"]));
    expect(revoke).toHaveBeenCalledWith(url);
    expect(notify).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.request("document:1:1", render);
    await store.whenIdle();
    expect(store.get("document:1:1")).not.toBe(url);
    store.clear();
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it("bounds aggregate and per-PNG bytes without retrying deterministic failures", async () => {
    const store = createThumbnailStore();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const limit = MAX_THUMBNAIL_CACHE_BYTES / MAX_THUMBNAIL_BYTES;
    for (let i = 0; i <= limit; i++) {
      store.request(String(i), async () => png(MAX_THUMBNAIL_BYTES));
      await store.whenIdle();
    }
    expect(store.get("0")).toBe("");
    expect(store.get("1")).toBeTruthy();
    expect(revoke).toHaveBeenCalledOnce();
    const oversized = vi.fn(async () => png(MAX_THUMBNAIL_BYTES + 1));
    const unsupported = vi.fn(async () => {
      throw new Error("unsupported");
    });
    for (let i = 0; i < 2; i++) {
      store.request("large", oversized);
      store.request("unsupported", unsupported);
      await store.whenIdle();
    }
    expect(oversized).toHaveBeenCalledOnce();
    expect(unsupported).toHaveBeenCalledOnce();
    expect(store.get("large")).toBe("");
    store.clear();
    expect(revoke).toHaveBeenCalledTimes(limit + 1);
  });
});
