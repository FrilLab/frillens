import { describe, expect, it } from "vitest";
import { hostPermissionPattern } from "../lib/runtime/http-url";
import {
  MAX_BODY_CHARS,
  MAX_MEDIA_BODY_CHARS,
  parseResourceBody,
  parseResourceList,
  parseResourceRequest,
} from "../lib/runtime/resource-bridge";
import { parseResourceMetadataList } from "../lib/runtime/resource-metadata";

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

  it("retains bounded recorded sizes without accepting invalid metadata", () => {
    expect(
      parseResourceMetadataList([
        { url: request.url, observedSize: 19149 },
        { url: request.url, observedSize: 1 },
        { url: "https://cdn.test/unknown.svg", observedSize: 0 },
        { url: "https://cdn.test/invalid.svg", observedSize: -1 },
        { url: "https://cdn.test/fraction.svg", observedSize: 1.5 },
        {
          url: "https://cdn.test/huge.svg",
          observedSize: Number.MAX_SAFE_INTEGER + 1,
        },
        {
          url: "https://cdn.test/large.png",
          observedSize: 2 * 1024 * 1024 * 1024,
          mime: "Image/PNG; charset=utf-8",
        },
        "https://cdn.test/legacy.svg",
        { url: "file:///tmp/private.svg", observedSize: 12 },
      ]),
    ).toEqual([
      { url: "https://cdn.test/wood.svg?v=1", observedSize: 19149 },
      { url: "https://cdn.test/unknown.svg" },
      { url: "https://cdn.test/invalid.svg" },
      { url: "https://cdn.test/fraction.svg" },
      { url: "https://cdn.test/huge.svg" },
      {
        url: "https://cdn.test/large.png",
        observedSize: 2 * 1024 * 1024 * 1024,
        mime: "image/png",
      },
      { url: "https://cdn.test/legacy.svg" },
    ]);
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

  it("uses the larger bridge cap only for explicit media reads", () => {
    const body = "a".repeat(Math.ceil((24 * 1024 * 1024) / 3) * 4);
    expect(parseResourceBody({ mime: "video/mp4", body }, true)?.body).toBe(
      body,
    );
    expect(parseResourceBody({ mime: "video/mp4", body })).toBeNull();
    expect(parseResourceBody({ mime: "image/png", body }, true)).toBeNull();
    expect(
      parseResourceBody(
        { mime: "video/mp4", body: "a".repeat(MAX_MEDIA_BODY_CHARS + 1) },
        true,
      ),
    ).toBeNull();
  });

  it("keeps recorded font reads separate from media and image responses", () => {
    expect(parseResourceRequest({ ...request, font: true })?.font).toBe(true);
    expect(
      parseResourceRequest({ ...request, font: true, media: true }),
    ).toBeNull();
    expect(
      parseResourceBody({ mime: "font/woff2", body: "YWJj" }, false, true),
    ).toEqual({ mime: "font/woff2", body: "YWJj" });
    expect(
      parseResourceBody({ mime: "image/png", body: "YWJj" }, false, true),
    ).toBeNull();
  });

  it("requests the exact host scheme, not all sites or subdomains", () => {
    expect(hostPermissionPattern(request.url)).toBe("https://cdn.test/*");
    expect(hostPermissionPattern("https://user:pass@cdn.test/a")).toBeNull();
    expect(hostPermissionPattern("chrome://settings")).toBeNull();
  });
});
