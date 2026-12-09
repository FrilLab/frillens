import { describe, expect, it } from "vitest";
import { hasVisibleModelPixels } from "../lib/rendering/model-preview-pixels";

describe("model preview pixels", () => {
  it("rejects fully transparent PNG pixels even with RGB data", () => {
    expect(hasVisibleModelPixels(new Uint8Array([255, 0, 0, 0]))).toBe(false);
    expect(hasVisibleModelPixels(new Uint8Array(192 * 112 * 4))).toBe(false);
  });

  it("accepts visible dark or partially transparent geometry", () => {
    expect(hasVisibleModelPixels(new Uint8Array([0, 0, 0, 255]))).toBe(true);
    expect(hasVisibleModelPixels(new Uint8Array([0, 0, 0, 16]))).toBe(true);
  });
});
