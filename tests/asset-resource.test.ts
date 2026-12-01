import { describe, expect, it } from "vitest";
import {
  canReadAsset,
  MAX_ASSET_BYTES,
  networkImage,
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
      name: "asset-picture.gif",
      size: 42,
      startedAt: Date.parse(entry.startedDateTime),
    });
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

  it("limits body reads to known positive sizes", () => {
    expect(canReadAsset({ size: null })).toBe(false);
    expect(canReadAsset({ size: 0 })).toBe(false);
    expect(canReadAsset({ size: MAX_ASSET_BYTES + 1 })).toBe(false);
    expect(canReadAsset({ size: MAX_ASSET_BYTES })).toBe(true);
  });
});
