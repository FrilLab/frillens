import { afterEach, expect, it, vi } from "vitest";
import { observedResourceChunk } from "../lib/assets/observed-stream";

const origin = "https://example.test";
const url = `${origin}/observed-audio`;

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["audio/mp3", "audio/mpeg"],
  ["audio/wave", "audio/wav"],
  ["audio/x-m4a", "audio/mp4"],
])(
  "accepts the known %s alias for %s and preserves the credentialless read",
  async (mime, expected) => {
    vi.stubGlobal("location", { origin });
    vi.stubGlobal("addEventListener", vi.fn());
    vi.stubGlobal("removeEventListener", vi.fn());
    const fetch = vi.fn(
      async () =>
        new Response(new Uint8Array([1]), {
          headers: { "content-type": mime, "content-length": "1" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(
        observedResourceChunk("fixture", "open", url, origin, expected, 1024),
      ).resolves.toMatchObject({ mime, size: 1 });
      expect(fetch).toHaveBeenCalledWith(
        url,
        expect.objectContaining({
          credentials: "omit",
          redirect: "error",
          mode: "same-origin",
        }),
      );
    } finally {
      await observedResourceChunk(
        "fixture",
        "close",
        url,
        origin,
        expected,
        1024,
      );
    }
  },
);

it("hands over a slow transfer in parts and stays open while it is read", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { origin });
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal("removeEventListener", vi.fn());
  let sent = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            type: "bytes",
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 300));
              controller.enqueue(new Uint8Array([++sent]));
            },
          }),
          { headers: { "content-type": "model/gltf-binary" } },
        ),
    ),
  );
  const run = (action: "open" | "read" | "close") =>
    observedResourceChunk(
      "slow",
      action,
      url,
      origin,
      "model/gltf-binary",
      1024 * 1024,
    );
  try {
    await run("open");
    // Longer in total than the timer that cleans up an abandoned stream.
    for (let part = 0; part < 3; part++) {
      const reading = run("read");
      await vi.advanceTimersByTimeAsync(1000);
      const reply = await reading;
      expect(reply).toMatchObject({ body: expect.any(String) });
      await vi.advanceTimersByTimeAsync(100_000);
    }
    await vi.advanceTimersByTimeAsync(20_001);
    await expect(run("read")).resolves.toMatchObject({
      reason: expect.any(String),
    });
  } finally {
    await run("close");
    vi.useRealTimers();
  }
});
