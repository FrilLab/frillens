import { describe, expect, it } from "vitest";
import {
  allowQuickNativeFallback,
  originalTabUrl,
  supportsImageActions,
} from "../lib/assets/quick-actions";
import { SvgStageError } from "../lib/assets/svg/types";
import type { Asset } from "../types/asset";

const asset: Asset = {
  id: 1,
  name: "image.webp",
  format: "webp",
  category: "image",
  size: null,
  sources: ["dom"],
};

describe("thumbnail actions", () => {
  it("accepts image cards but not video or texture metadata", () => {
    expect(supportsImageActions(asset)).toBe(true);
    expect(supportsImageActions({ ...asset, format: "ktx2" })).toBe(false);
    expect(supportsImageActions({ ...asset, category: "video" })).toBe(false);
  });

  it("only opens observed HTTP URLs and rejects unsafe assets", () => {
    expect(originalTabUrl(asset, "https://example.com/image.webp")).toBe(
      "https://example.com/image.webp",
    );
    expect(originalTabUrl(asset, "data:image/png;base64,AA==")).toBeNull();
    expect(originalTabUrl(asset, "javascript:alert(1)")).toBeNull();
    expect(
      originalTabUrl(
        {
          ...asset,
          diagnostic: {
            stage: "sanitization",
            status: "ready",
            reason: "sanitized:event_handler_attribute",
          },
        },
        "https://example.com/image.svg",
      ),
    ).toBeNull();
  });

  it("never falls back to native download after a security or size rejection", () => {
    expect(allowQuickNativeFallback(asset, new Error("unavailable"))).toBe(
      true,
    );
    expect(
      allowQuickNativeFallback(
        asset,
        new SvgStageError(
          "unsupported",
          "mime_classification",
          "invalid_svg",
          "signature_mismatch",
        ),
      ),
    ).toBe(false);
  });
});
