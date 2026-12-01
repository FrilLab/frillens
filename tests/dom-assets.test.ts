import { describe, expect, it } from "vitest";
import {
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
      name: "asset-hero.webp",
    });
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

  it("bounds untrusted snapshot strings", () => {
    expect(
      parseDomSnapshot({
        urls: [{ url: "bad", source: "dom" }],
        svgs: ["<svg/>", "x".repeat(MAX_INLINE_BYTES + 1), 42],
      }),
    ).toEqual({ urls: [], svgs: ["<svg/>"], locals: [] });
  });
});
