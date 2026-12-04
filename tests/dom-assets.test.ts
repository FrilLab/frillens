import { describe, expect, it } from "vitest";
import {
  hasHttpAssetEvidence,
  MAX_INLINE_BYTES,
  parseDomImage,
  parseDomSnapshot,
} from "../lib/assets/dom";

describe("DOM asset metadata", () => {
  it("classifies a CSS image without exposing its query in the filename", () => {
    expect(
      parseDomImage({
        url: "https://example.test/hero.webp?x=1#fragment",
        source: "background",
      }),
    ).toMatchObject({
      url: "https://example.test/hero.webp?x=1",
      source: "background",
      classification: { format: "webp", category: "image" },
      name: "hero.webp",
    });
  });

  it("requires passive evidence for unknown external HTTP assets", () => {
    const url = "https://cdn.test/cookie";
    const origin = "https://example.test";
    expect(hasHttpAssetEvidence(url, origin)).toBe(false);
    expect(hasHttpAssetEvidence(url, origin, "unknown")).toBe(false);
    expect(hasHttpAssetEvidence(url, origin, "png")).toBe(true);
    expect(
      hasHttpAssetEvidence(url, origin, null, { width: 16, height: 16 }),
    ).toBe(true);
    expect(hasHttpAssetEvidence(url, origin, null, undefined, 128)).toBe(true);
    expect(hasHttpAssetEvidence(`${origin}/image`, origin)).toBe(true);
  });

  it("keeps extensionless references for network matching", () => {
    expect(
      parseDomImage({ url: "https://example.test/image/1", source: "dom" }),
    ).toMatchObject({ classification: null });
  });

  it.each(["data:image/png;base64,AA==", "file:///a.svg", "javascript:1"])(
    "rejects unsupported URL %s",
    (url) => {
      expect(parseDomImage({ url, source: "dom" })).toBeNull();
    },
  );

  it("retains supported local references separately", () => {
    const url = "data:image/gif;base64,R0lGODlhAAE=";
    expect(parseDomSnapshot({ urls: [{ url, source: "dom" }] })).toEqual({
      urls: [],
      svgs: [],
      locals: [{ url, source: "dom" }],
    });
  });

  it("keeps bounded SVG hints aligned with accepted sources", () => {
    expect(
      parseDomSnapshot({
        svgs: [42, "<svg/>"],
        svgHints: [
          { color: "#000" },
          { color: "#fff", bounds: [0, 0, 24, 24] },
        ],
      }),
    ).toMatchObject({
      svgs: ["<svg/>"],
      svgHints: [{ color: "#fff", bounds: [0, 0, 24, 24] }],
    });
  });

  it("merges observed media size and metadata without overwriting them with a duplicate", () => {
    const url = "https://example.test/clip.mp4";
    expect(
      parseDomSnapshot({
        media: [
          { url, category: "video", observedSize: 8000000, duration: 10 },
          { url, category: "video", poster: "https://example.test/poster.jpg" },
        ],
      }).media,
    ).toMatchObject([
      {
        url,
        observedSize: 8000000,
        duration: 10,
        poster: "https://example.test/poster.jpg",
      },
    ]);
  });

  it("bounds untrusted snapshot strings", () => {
    expect(
      parseDomSnapshot({
        urls: [{ url: "bad", source: "dom" }],
        svgs: ["<svg/>", "x".repeat(MAX_INLINE_BYTES + 1), 42],
      }),
    ).toEqual({ urls: [], svgs: ["<svg/>"], locals: [] });
  });
});
