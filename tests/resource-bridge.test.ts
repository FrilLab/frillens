import { describe, expect, it } from "vitest";
import {
  hostPermissionPattern,
  MAX_BODY_CHARS,
  parseResourceBody,
  parseResourceList,
  parseResourceRequest,
} from "../lib/runtime/resource-bridge";

describe("recorded resource bridge boundary", () => {
  const request = {
    tabId: 42,
    origin: "https://example.test",
    timeOrigin: 1700000000000,
    action: "read",
    url: "https://cdn.test/wood.svg?v=1#preview",
  };

  it("retains exact query identity and rejects privileged or credential URLs", () => {
    expect(parseResourceRequest(request)?.url).toBe(
      "https://cdn.test/wood.svg?v=1",
    );
    for (const url of [
      "chrome://settings",
      "file:///tmp/asset.svg",
      "https://user:secret@cdn.test/wood.svg",
      "data:image/svg+xml,hello",
    ]) {
      expect(parseResourceRequest({ ...request, url })).toBeNull();
    }
    expect(
      parseResourceRequest({ ...request, origin: "https://example.test/path" }),
    ).toBeNull();
    expect(parseResourceRequest({ ...request, timeOrigin: 0 })).toBeNull();
    expect(parseResourceRequest({ ...request, tabId: -1 })).toBeNull();
  });

  it("bounds and deduplicates projected URLs without merging query variants", () => {
    expect(
      parseResourceList([
        request.url,
        request.url,
        "https://cdn.test/wood.svg?v=2",
        "file:///tmp/asset.svg",
      ]),
    ).toEqual([
      "https://cdn.test/wood.svg?v=1",
      "https://cdn.test/wood.svg?v=2",
    ]);
    expect(
      parseResourceList(
        Array.from({ length: 300 }, (_, i) => `https://cdn.test/${i}.png`),
      ),
    ).toHaveLength(200);
  });

  it("does not accept an oversized body or invalid payload type", () => {
    expect(parseResourceBody({ mime: "image/svg+xml", body: "YWJj" })).toEqual({
      mime: "image/svg+xml",
      body: "YWJj",
    });
    expect(
      parseResourceBody({
        mime: "image/png",
        body: "a".repeat(MAX_BODY_CHARS + 1),
      }),
    ).toBeNull();
    expect(parseResourceBody({ mime: "image/png", body: 42 })).toBeNull();
  });

  it("requests the exact host scheme, not all sites or subdomains", () => {
    expect(hostPermissionPattern(request.url)).toBe("https://cdn.test/*");
    expect(hostPermissionPattern("https://user:pass@cdn.test/a")).toBeNull();
    expect(hostPermissionPattern("chrome://settings")).toBeNull();
  });
});
