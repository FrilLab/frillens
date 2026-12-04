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
