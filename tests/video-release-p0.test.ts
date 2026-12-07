import { afterEach, describe, expect, it, vi } from "vitest";
import { runHlsVodPipeline } from "../lib/video/processing/stream-pipeline";
import type { StreamingMediaSink } from "../lib/video/storage/streaming-file-writer";
import {
  cleanupTemporaryMediaStore,
  createTemporaryMediaStore,
} from "../lib/video/storage/temporary-media-store";
import {
  createStreamingTsMuxer,
  disposeVideoWorker,
} from "../lib/video/workers/video-worker-client";

afterEach(() => {
  disposeVideoWorker();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Release media safety", () => {
  it("does not silently omit a separate HLS audio rendition", async () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="audio"',
      "video.m3u8",
    ].join("\n");
    const media = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:2",
      "#EXTINF:2,",
      "segment.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");
    for (const audio of ["#EXTM3U", media]) {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(master))
        .mockResolvedValueOnce(new Response(media))
        .mockResolvedValueOnce(new Response(audio));
      vi.stubGlobal("fetch", fetchMock);
      const sink: StreamingMediaSink = {
        write: vi.fn(),
        getBytesWritten: () => 0,
        commit: vi.fn(),
        abort: vi.fn(),
      };
      await expect(
        runHlsVodPipeline({
          manifestUrl: "https://cdn.example.com/master.m3u8",
          protocol: "hls",
          sink,
        }),
      ).rejects.toMatchObject({
        code: audio === media ? "UNSUPPORTED_CONTAINER" : "INVALID_MANIFEST",
      });
      expect(sink.write).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    }
  });

  it("terminates an unresponsive worker even after the local request is cancelled", async () => {
    vi.useFakeTimers();
    const terminate = vi.fn();
    class StalledWorker extends EventTarget {
      postMessage() {}
      terminate = terminate;
    }
    vi.stubGlobal("Worker", StalledWorker);
    const controller = new AbortController();
    const request = createStreamingTsMuxer({ signal: controller.signal });
    const rejected = expect(request).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejected;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("recovers orphaned temporary files without deleting active outputs", async () => {
    const entries = new Set(["vdl-orphan.bin", "unrelated.txt"]);
    const held = new Set<string>();
    const request = async (
      name: string,
      options: object | ((lock: object | null) => Promise<void>),
      callback?: (lock: object | null) => Promise<void>,
    ) => {
      const run = typeof options === "function" ? options : callback;
      if (!run) throw new Error("missing lock callback");
      if (held.has(name)) return run(null);
      held.add(name);
      try {
        await run({});
      } finally {
        held.delete(name);
      }
    };
    const dir = {
      async *keys() {
        yield* entries;
      },
      async removeEntry(name: string) {
        if (!entries.delete(name)) throw new Error("not found");
      },
      async getFileHandle(name: string) {
        entries.add(name);
        return {
          createWritable: async () => ({
            write: async () => {},
            close: async () => {},
            abort: async () => {},
          }),
        };
      },
    };
    vi.stubGlobal("navigator", {
      locks: { request },
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => dir,
        }),
        estimate: async () => ({ quota: 1024 ** 3, usage: 0 }),
      },
    });
    const store = await createTemporaryMediaStore("job", "video.mp4");
    try {
      expect(store.backing).toBe("opfs");
      expect(entries.has("vdl-orphan.bin")).toBe(false);
      const active = [...entries].find((name) => name.endsWith(".bin"));
      expect(active).toBeDefined();
      entries.add("live-orphan.bin");
      expect(await cleanupTemporaryMediaStore()).toBe(1);
      expect(entries.has("live-orphan.bin")).toBe(false);
      expect(entries.has(active ?? "")).toBe(true);
      expect(entries.has("unrelated.txt")).toBe(true);
    } finally {
      await store.dispose();
    }
    expect([...entries]).toEqual(["unrelated.txt"]);
  });
});
