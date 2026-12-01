import { describe, expect, it } from "vitest";
import {
  createAssetBlob,
  decodeAssetBytes,
  matchesRasterSignature,
} from "../lib/assets/content";

describe("asset response validation", () => {
  it("preserves GIF bytes in a typed blob", async () => {
    const original = Uint8Array.from([71, 73, 70, 56, 57, 97, 0, 1]);
    const blob = createAssetBlob(
      btoa(String.fromCharCode(...original)),
      "base64",
      "gif",
    );
    expect(blob.type).toBe("image/gif");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(original);
  });

  it("rejects a mismatched signature", () => {
    expect(() => createAssetBlob(btoa("<html>"), "base64", "png")).toThrow();
  });

  it("rejects non-base64 raster content", () => {
    expect(() => decodeAssetBytes("GIF89a", "", "gif")).toThrow();
  });

  it("recognizes supported raster signatures", () => {
    expect(
      matchesRasterSignature(
        Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
        "png",
      ),
    ).toBe(true);
    expect(
      matchesRasterSignature(Uint8Array.from([255, 216, 255]), "jpeg"),
    ).toBe(true);
    expect(
      matchesRasterSignature(new TextEncoder().encode("RIFF0000WEBP"), "webp"),
    ).toBe(true);
    expect(
      matchesRasterSignature(new TextEncoder().encode("GIF87a"), "gif"),
    ).toBe(true);
  });
});
