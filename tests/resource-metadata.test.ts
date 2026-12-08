import { describe, expect, it } from "vitest";
import { hostPermissionPattern } from "../lib/runtime/http-url";
import { parseResourceMetadataList } from "../lib/runtime/resource-metadata";

describe("observed resource metadata boundary", () => {
  const url = "https://cdn.test/wood.svg?v=1#preview";

  it("retains bounded observed sizes without accepting invalid metadata", () => {
    expect(
      parseResourceMetadataList([
        { url: url, observedSize: 19149 },
        { url: url, observedSize: 1 },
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

  it("requests the exact host scheme, not all sites or subdomains", () => {
    expect(hostPermissionPattern(url)).toBe("https://cdn.test/*");
    expect(hostPermissionPattern("https://user:pass@cdn.test/a")).toBeNull();
    expect(hostPermissionPattern("chrome://settings")).toBeNull();
  });
});
