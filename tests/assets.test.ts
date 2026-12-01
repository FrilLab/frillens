import { describe, expect, it } from "vitest";
import { classifyAssetMimeType } from "../lib/assets/classify";

describe("asset MIME classification", () => {
  it.each([
    ["image/png", "png", "image"],
    ["image/jpeg", "jpeg", "image"],
    ["image/webp", "webp", "image"],
    ["image/avif", "avif", "image"],
    ["image/gif", "gif", "animation"],
    ["image/svg+xml", "svg", "vector"],
    [" IMAGE/SVG+XML ; charset=UTF-8", "svg", "vector"],
  ])("classifies %s", (mime, format, category) => {
    expect(classifyAssetMimeType(mime)).toEqual({ format, category });
  });

  it.each([
    "",
    "text/html",
    "application/javascript",
    "application/json",
    "application/octet-stream",
    "image/unknown",
    "image/png-extra",
  ])("does not classify %s as an asset", (mime) => {
    expect(classifyAssetMimeType(mime)).toBeNull();
  });
});
