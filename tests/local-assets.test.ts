import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataImage, isLocalBlobUrl, MAX_DATA_URL } from "../lib/assets/local";

describe("local image references", () => {
  beforeEach(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("decodes base64 GIF", async () => {
    const blob = dataImage("data:image/gif;base64,R0lGODlhAAE=");
    expect(blob.type).toBe("image/gif");
    expect(blob.size).toBe(8);
  });

  it("decodes percent-encoded binary bytes", async () => {
    const blob = dataImage("data:image/gif,GIF89a%00%01");
    expect(await blob.text()).toBe("GIF89a\u0000\u0001");
  });

  it("decodes utf8 and unencoded SVG data URLs", async () => {
    const blob = dataImage(
      'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><text x="2" y="12">★</text></svg>',
    );
    expect(blob.type).toBe("image/svg+xml");
    expect(await blob.text()).toContain("★");
  });

  it.each([
    "data:text/html,hello",
    "data:image/png;base64,AAAA",
    "data:image/gif,%GG",
    `data:image/gif,${"x".repeat(MAX_DATA_URL)}`,
  ])("rejects invalid local content", (value) => {
    expect(() => dataImage(value)).toThrow();
  });

  it("only recognizes bounded HTTP-origin Blob URLs", () => {
    expect(
      isLocalBlobUrl(
        "blob:https://example.test/01234567-1234-1234-1234-123456789012",
      ),
    ).toBe(true);
    expect(
      isLocalBlobUrl("blob:null/01234567-1234-1234-1234-123456789012"),
    ).toBe(false);
    expect(isLocalBlobUrl("https://example.test/image")).toBe(false);
  });
});
