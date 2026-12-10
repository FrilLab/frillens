import { describe, expect, it, vi } from "vitest";
import { exportName } from "../lib/assets/export";
import { inspectFontBlob } from "../lib/assets/font";
import { assetDisplayName, fontFilename } from "../lib/assets/font-name";
import { safeZipName } from "../lib/assets/zip";
import { assetWorker } from "../lib/workers/client";
import type { Asset } from "../types/asset";
import type { FontDetails } from "../types/font";

const details: FontDetails = {
  format: "woff2",
  family: "Roboto",
  fullName: "Roboto Regular",
  postscript: "Roboto-Regular",
  ascent: 1900,
  descent: -500,
  width: 5,
  style: "Regular",
  license: "",
  glyphs: 8,
  weight: 400,
  unitsPerEm: 2048,
  sampleCoverage: "Beinsu",
  axes: [],
};
const asset: Asset = {
  id: 1,
  name: "font.woff2",
  format: "woff2",
  category: "font",
  size: 1300,
  sources: ["dom"],
  status: "ready",
  formatConfidence: "confirmed",
  fontFace: { ...details, origin: "https://example.test" },
};

describe("validated font names", () => {
  it("uses family metadata and keeps the actual file format", () => {
    expect(assetDisplayName(asset)).toBe("Roboto.woff2");
    expect(asset.name).toBe("font.woff2");
    expect(
      fontFilename({ ...details, family: "Google Sans Flex" }, "woff2"),
    ).toBe("GoogleSansFlex.woff2");
    expect(
      fontFilename({ ...details, style: "Bold Italic", weight: 700 }, "ttf"),
    ).toBe("Roboto-BoldItalic.ttf");
  });

  it("does not rename unverified or unsafe assets", () => {
    expect(assetDisplayName({ ...asset, status: "loading" })).toBe(asset.name);
    expect(
      assetDisplayName({
        ...asset,
        diagnostic: {
          stage: "security_validation",
          status: "export_restricted",
          reason: "signature_mismatch",
        },
      }),
    ).toBe(asset.name);
  });

  it("sanitizes metadata without treating it as a path", () => {
    expect(fontFilename({ ...details, family: "../CON" }, "woff2")).toBe(
      "_CON.woff2",
    );
    expect(
      fontFilename({ ...details, family: "///" }, "woff2"),
    ).toBeUndefined();
    expect(
      fontFilename({ ...details, family: "A".repeat(256) }, "woff2")?.length,
    ).toBeLessThanOrEqual(100);
  });

  it("uses only exact Blob metadata for export and preserves ZIP collisions", async () => {
    const blob = new Blob(["font"], { type: "font/woff2" });
    const other = new Blob(["other"], { type: "font/woff2" });
    const worker = vi.spyOn(assetWorker, "run").mockResolvedValue(details);
    try {
      expect(exportName(asset, blob)).toBe("font.woff2");
      await inspectFontBlob(blob, "woff2");
      expect(exportName(asset, blob)).toBe("Roboto.woff2");
      expect(exportName(asset, other)).toBe("font.woff2");
      expect(exportName(asset, blob, false)).toBe("font.woff2");
      const used = new Set<string>();
      expect(safeZipName(exportName(asset, blob), used)).toBe("Roboto.woff2");
      expect(safeZipName(exportName(asset, blob), used)).toBe("Roboto-2.woff2");
    } finally {
      worker.mockRestore();
    }
  });
});
