import { describe, expect, it } from "vitest";
import {
  assetFilename,
  canReadAsset,
  MAX_ASSET_BYTES,
  networkImage,
  networkNonAsset,
  observedHarSize,
} from "../lib/assets/resource";

const entry = {
  request: {
    method: "GET",
    url: "https://example.test/picture.gif?token=synthetic",
  },
  response: { status: 200, content: { mimeType: "image/gif", size: 42 } },
  startedDateTime: "2026-01-01T00:00:00Z",
  getContent: () => undefined,
};

describe("network image metadata", () => {
  it("classifies without exposing query strings in names", () => {
    expect(networkImage(entry)).toMatchObject({
      format: "gif",
      category: "animation",
      name: "picture.gif",
      size: 42,
      startedAt: Date.parse(entry.startedDateTime),
    });
  });

  it("uses complete response metadata independently of body acquisition", () => {
    const headers = [{ name: "Content-Length", value: "104857600" }];
    const response = {
      status: 200,
      content: { mimeType: "image/png", size: -1 },
      headers,
    };
    expect(observedHarSize(response)).toBe(104857600);
    expect(observedHarSize({ ...response, status: 206 })).toBeNull();
    expect(
      observedHarSize({
        ...response,
        headers: [...headers, { name: "Content-Encoding", value: "gzip" }],
      }),
    ).toBeNull();
    expect(
      observedHarSize({
        ...response,
        content: { size: 128 },
        headers: [],
      }),
    ).toBe(128);
    expect(
      networkImage({
        ...entry,
        request: { ...entry.request, url: "https://cdn.test/asset" },
        response,
      }),
    ).toMatchObject({ name: "asset.png", size: 104857600, format: "png" });
    expect(
      networkNonAsset({
        ...entry,
        _resourceType: "image",
        response: { status: 200, content: { mimeType: "text/html" } },
      }),
    ).toMatchObject({ mime: "text/html" });
  });

  it("recognizes HTML navigation metadata without treating unrelated fetches as image evidence", () => {
    const response = {
      status: 200,
      content: { mimeType: "text/html; charset=utf-8", size: 4096 },
    };
    expect(
      networkNonAsset({ ...entry, _resourceType: "document", response }),
    ).toMatchObject({ mime: "text/html; charset=utf-8" });
    expect(
      networkNonAsset({ ...entry, _resourceType: "fetch", response }),
    ).toBeNull();
  });

  it("preserves original file names and corrects mismatched extensions", () => {
    expect(
      assetFilename(new URL("https://example.test/wood.svg?v=1"), "svg"),
    ).toBe("wood.svg");
    expect(
      assetFilename(new URL("https://example.test/photo.jpeg"), "jpeg"),
    ).toBe("photo.jpeg");
    expect(
      assetFilename(new URL("https://example.test/image/123"), "png"),
    ).toBe("123.png");
    expect(
      assetFilename(new URL("https://example.test/image.webp"), "png"),
    ).toBe("image.png");
  });

  it.each([
    ["40px-Wiktionary-logo.svg.png", "40px-Wiktionary-logo.png"],
    [
      "40px-Magnify-clip_%28sans_arrow%29.svg.png",
      "40px-Magnify-clip__sans_arrow_.png",
    ],
    ["logo.svg.svg.png", "logo.png"],
    ["logo.v2.svg.png", "logo.v2.png"],
    ["logo.v2.png", "logo.v2.png"],
    ["load.php.svg.png", "load.png"],
    ["CON.svg.png", "_CON.png"],
  ])("normalizes image suffixes in %s", (name, expected) => {
    const url = new URL(`https://example.test/thumb/${name}?variant=1`);
    expect(assetFilename(url, "png")).toBe(expected);
    expect(url.pathname).toContain(name);
  });

  it("preserves unknown names and valid aliases", () => {
    expect(
      assetFilename(new URL("https://example.test/logo.svg.png"), "unknown"),
    ).toBe("logo.svg.png");
    expect(
      assetFilename(new URL("https://example.test/photo.png.jpeg"), "jpeg"),
    ).toBe("photo.jpeg");
    expect(
      assetFilename(new URL("https://example.test/icon.svg.apng"), "png"),
    ).toBe("icon.apng");
  });

  it.each(["POST", "PUT", "DELETE"])("rejects %s requests", (method) => {
    expect(
      networkImage({ ...entry, request: { ...entry.request, method } }),
    ).toBeNull();
  });

  it.each([206, 302, 401, 403, 404, 500])("rejects status %s", (status) => {
    expect(
      networkImage({ ...entry, response: { ...entry.response, status } }),
    ).toBeNull();
  });

  it.each([
    "data:image/png;base64,AA==",
    "file:///image.png",
    "https://user:pass@example.test/a.png",
  ])("rejects non-HTTP or embedded credentials: %s", (url) => {
    expect(
      networkImage({ ...entry, request: { ...entry.request, url } }),
    ).toBeNull();
  });

  it("rejects missing timing or body reader", () => {
    expect(networkImage({ ...entry, startedDateTime: "" })).toBeNull();
    expect(networkImage({ ...entry, getContent: undefined })).toBeNull();
  });

  it("does not reject unknown or large sizes in canReadAsset; rejects empty or explicitly unreadable assets", () => {
    expect(canReadAsset({ size: null })).toBe(true);
    expect(canReadAsset({ size: 0 })).toBe(false);
    expect(canReadAsset({ size: MAX_ASSET_BYTES + 1 })).toBe(true);
    expect(canReadAsset({ size: MAX_ASSET_BYTES })).toBe(true);
    expect(canReadAsset({ size: 1024, readable: false })).toBe(false);
    expect(canReadAsset({ size: 1024, format: "mp4", readable: true })).toBe(
      false,
    );
    expect(canReadAsset({ size: null, category: "audio" })).toBe(false);
    expect(canReadAsset({ size: null, mediaStatus: "protected" })).toBe(false);
  });
});
