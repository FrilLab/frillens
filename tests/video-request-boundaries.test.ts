import { describe, expect, it, vi } from "vitest";
import { fetchSegmentBytes } from "../lib/video/processing/segment-fetcher";
import {
  fetchBoundedMediaRange,
  probeProgressiveMedia,
} from "../lib/video/protocols/progressive/progressive-source";

describe("Video resource request boundaries", () => {
  const url = "https://media.example.com/video.mp4";

  it("rejects redirects before issuing a second network request", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("redirect"));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        fetchSegmentBytes(url, undefined, { maxRetries: 0 }),
      ).rejects.toThrow("redirect");
      await expect(probeProgressiveMedia(url)).rejects.toThrow("redirect");
      await expect(
        fetchBoundedMediaRange(url, { start: 0, end: 15 }, 16),
      ).rejects.toThrow("redirect");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const call of fetchMock.mock.calls) {
        expect(call[0]).toBe(url);
        expect(call[1]).toMatchObject({
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not request a blocked segment host", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        fetchSegmentBytes("http://127.0.0.1/video.mp4"),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
