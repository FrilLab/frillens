import { describe, expect, it } from "vitest";
import { assetTrust } from "../lib/assets/asset-trust";
import { assetAllowedInMode } from "../lib/assets/batch";
import { MAX_MEDIA_BYTES } from "../lib/assets/resource";
import { largeMediaRoute } from "../lib/assets/stream-media";
import { MAX_STREAM_MEDIA_BYTES } from "../lib/wasm/iso";
import type { Asset } from "../types/asset";

const media = (overrides: Partial<Asset> = {}): Asset => ({
  id: 1,
  name: "video.mp4",
  category: "video",
  format: "mp4",
  size: null,
  sources: ["dom"],
  ...overrides,
});

describe("large media routing", () => {
  it("keeps the complete-body cap and streams only within the larger cap", () => {
    expect(largeMediaRoute(media({ size: MAX_MEDIA_BYTES }))).toBe("body");
    expect(largeMediaRoute(media({ size: MAX_MEDIA_BYTES + 1 }))).toBe(
      "stream",
    );
    expect(largeMediaRoute(media({ size: MAX_STREAM_MEDIA_BYTES }))).toBe(
      "stream",
    );
    expect(largeMediaRoute(media({ size: MAX_STREAM_MEDIA_BYTES + 1 }))).toBe(
      "original",
    );
  });

  it("routes advisory sizes and previously rejected complete bodies", () => {
    expect(largeMediaRoute(media({ observedSize: MAX_MEDIA_BYTES + 1 }))).toBe(
      "stream",
    );
    expect(largeMediaRoute(media({ status: "size_limit_exceeded" }))).toBe(
      "stream",
    );
    expect(largeMediaRoute(media())).toBe("body");
  });

  it("does not route unsupported large containers or images to media streaming", () => {
    expect(
      largeMediaRoute(media({ format: "webm", size: MAX_MEDIA_BYTES + 1 })),
    ).toBe("original");
    expect(
      largeMediaRoute(
        media({ category: "image", format: "png", size: MAX_MEDIA_BYTES + 1 }),
      ),
    ).toBe("body");
  });

  it("keeps oversized media unverified and visible in Safe mode", () => {
    const asset = media({
      size: MAX_STREAM_MEDIA_BYTES + 1,
      status: "size_limit_exceeded",
      diagnostic: {
        stage: "decoding",
        status: "size_limit_exceeded",
        reason: "media_bytes_exceeded",
      },
    });
    expect(assetTrust(asset)).toBe("unverified");
    expect(assetAllowedInMode(asset, true)).toBe(true);
  });
});
