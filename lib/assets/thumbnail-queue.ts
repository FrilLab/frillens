import { ObjectUrlRegistry } from "../runtime/object-url";
import { MAX_ASSETS } from "./resource";

export const THUMBNAIL_WIDTH = 192;
export const THUMBNAIL_HEIGHT = 112;
export const MAX_THUMBNAIL_BYTES = 128 * 1024;
export const MAX_THUMBNAIL_CACHE_BYTES = 8 * 1024 * 1024;

type Job = (signal: AbortSignal) => Promise<void>;

export function createThumbnailQueue() {
  const pending = new Map<string, { job: Job; controller: AbortController }>();
  const idle = new Set<() => void>();
  let active: { key: string; controller: AbortController } | undefined;

  function pump() {
    if (active) return;
    const next = pending.entries().next().value;
    if (!next) {
      for (const resolve of idle) resolve();
      idle.clear();
      return;
    }
    const [key, { job, controller }] = next;
    pending.delete(key);
    active = { key, controller };
    void Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted) return job(controller.signal);
      })
      .catch(() => {})
      .finally(() => {
        active = undefined;
        pump();
      });
  }

  return {
    whenIdle: () =>
      active
        ? new Promise<void>((resolve) => idle.add(resolve))
        : Promise.resolve(),
    enqueue(key: string, job: Job) {
      if (
        pending.has(key) ||
        (active?.key === key && !active.controller.signal.aborted) ||
        pending.size >= MAX_ASSETS
      )
        return;
      const controller = new AbortController();
      pending.set(key, { job, controller });
      pump();
      return () => {
        controller.abort();
        if (pending.get(key)?.controller === controller) pending.delete(key);
      };
    },
    cancel(key: string) {
      const queued = pending.get(key);
      if (queued) {
        queued.controller.abort();
        pending.delete(key);
      }
      if (active?.key === key) {
        active.controller.abort();
      }
    },
    retain(keys: ReadonlySet<string>) {
      for (const [key, { controller }] of pending) {
        if (keys.has(key)) continue;
        controller.abort();
        pending.delete(key);
      }
      if (active && !keys.has(active.key)) active.controller.abort();
    },
    clear() {
      for (const { controller } of pending.values()) controller.abort();
      pending.clear();
      active?.controller.abort();
    },
  };
}

export function createThumbnailStore() {
  const queue = createThumbnailQueue();
  const urls = new ObjectUrlRegistry();
  const cache = new Map<string, { url: string; bytes: number }>();
  const attempted = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  let bytes = 0;

  function notify(key: string) {
    for (const listener of listeners.get(key) ?? []) listener();
  }

  function evict(key: string) {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    bytes -= entry.bytes;
    urls.revoke(entry.url);
    notify(key);
  }

  return {
    whenIdle: queue.whenIdle,
    cancelJobs: queue.clear,
    get: (key: string) => cache.get(key)?.url ?? "",
    seed(key: string, png: Blob) {
      if (
        !png.size ||
        png.size > MAX_THUMBNAIL_BYTES ||
        png.type !== "image/png"
      )
        return;
      queue.cancel(key);
      if (cache.has(key)) evict(key);
      for (const oldest of cache.keys()) {
        if (bytes + png.size <= MAX_THUMBNAIL_CACHE_BYTES) break;
        evict(oldest);
      }
      cache.set(key, { url: urls.create(png), bytes: png.size });
      bytes += png.size;
      attempted.add(key);
      notify(key);
    },
    subscribe(key: string, listener: () => void) {
      const set = listeners.get(key) ?? new Set();
      listeners.set(key, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(key);
      };
    },
    request(key: string, render: (signal: AbortSignal) => Promise<Blob>) {
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        cache.set(key, cached);
        return;
      }
      if (attempted.has(key) || attempted.size >= MAX_ASSETS) return;
      return queue.enqueue(key, async (signal) => {
        try {
          const png = await render(signal);
          signal.throwIfAborted();
          if (
            !png.size ||
            png.size > MAX_THUMBNAIL_BYTES ||
            png.type !== "image/png" ||
            cache.has(key)
          )
            return;
          for (const oldest of cache.keys()) {
            if (bytes + png.size <= MAX_THUMBNAIL_CACHE_BYTES) break;
            evict(oldest);
          }
          cache.set(key, { url: urls.create(png), bytes: png.size });
          bytes += png.size;
          notify(key);
        } finally {
          // Keep deterministic failures and capacity evictions from restarting
          // expensive work each time the card re-enters the viewport.
          if (!signal.aborted) attempted.add(key);
        }
      });
    },
    retain(keys: ReadonlySet<string>) {
      queue.retain(keys);
      for (const key of attempted) {
        if (keys.has(key)) continue;
        attempted.delete(key);
        evict(key);
      }
    },
    clear() {
      queue.clear();
      attempted.clear();
      for (const key of cache.keys()) evict(key);
    },
  };
}

export type ThumbnailStore = ReturnType<typeof createThumbnailStore>;
