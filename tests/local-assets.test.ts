import { describe, expect, it } from "vitest";
import { dataImage, isLocalBlobUrl, MAX_DATA_URL } from "../lib/assets/local";

describe("local image references", () => {
  it("decodes base64 GIF", async () => {
    const blob = dataImage("data:image/gif;base64,R0lGODlhAAE=");
    expect(blob.type).toBe("image/gif");
    expect(blob.size).toBe(8);
  });

  it("decodes percent-encoded binary bytes", async () => {
    const blob = dataImage("data:image/gif,GIF89a%00%01");
    expect(await blob.text()).toBe("GIF89a\u0000\u0001");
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
