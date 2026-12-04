import { describe, expect, it } from "vitest";
import { fontFamilyCards } from "../lib/assets/font-family";
import type { Asset } from "../types/asset";

const font = (id: number, weight = 400): Asset => ({
  id,
  name: `Example-${weight}.woff2`,
  category: "font",
  format: "woff2",
  size: 100,
  sources: ["dom"],
  status: "ready",
  formatConfidence: "confirmed",
  fontFace: {
    family: "Example",
    style: weight === 400 ? "Regular" : "Bold",
    weight,
    sampleCoverage: "Aa",
    origin: "https://example.com",
  },
});

describe("font family cards", () => {
  it("groups verified family members and retains original asset IDs", () => {
    const bold = font(1, 700);
    const regular = font(2);
    const cards = fontFamilyCards([bold, regular]);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.asset).toBe(regular);
    expect(cards[0]?.family).toBe("Example");
    expect(cards[0]?.members).toEqual([bold, regular]);
  });

  it("does not group inferred or unsafe font candidates", () => {
    const unresolved = font(4);
    delete unresolved.fontFace;
    const assets: Asset[] = [
      font(1),
      { ...font(2), status: "loading" },
      {
        ...font(3),
        diagnostic: {
          stage: "security_validation",
          status: "export_restricted",
          reason: "signature_mismatch",
        },
      },
      unresolved,
    ];
    expect(fontFamilyCards(assets)).toHaveLength(4);
  });

  it("keeps other families and source origins separate", () => {
    const a = font(1);
    const b = font(2);
    const c = font(3);
    if (!b.fontFace || !c.fontFace) throw new Error("missing fixture metadata");
    b.fontFace = { ...b.fontFace, family: "Different" };
    c.fontFace = { ...c.fontFace, origin: "https://other.example.com" };
    expect(fontFamilyCards([a, b, c])).toHaveLength(3);
  });

  it("groups legacy weight-specific names with corroborating filenames", () => {
    const semiBold = font(1, 600);
    const bold = font(2, 700);
    if (!semiBold.fontFace || !bold.fontFace)
      throw new Error("missing fixture metadata");
    semiBold.name = "source-sans-pro-v14-latin-600.woff2";
    bold.name = "source-sans-pro-v14-latin-700.woff2";
    semiBold.fontFace.family = "Source Sans Pro SemiBold";
    bold.fontFace.family = "Source Sans Pro";
    const cards = fontFamilyCards([semiBold, bold]);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.family).toBe("Source Sans Pro");
    expect(cards[0]?.members).toEqual([semiBold, bold]);
  });

  it("does not strip weight names without matching font evidence", () => {
    const regular = font(1);
    const other = font(2, 700);
    if (!other.fontFace) throw new Error("missing fixture metadata");
    other.fontFace.family = "Example Bold";
    other.name = "unrelated-700.woff2";
    expect(fontFamilyCards([regular, other])).toHaveLength(2);
    other.name = "Example-700.woff2";
    other.fontFace.weight = 600;
    expect(fontFamilyCards([regular, other])).toHaveLength(2);
  });

  it("prefers a representative with supported sample characters", () => {
    const regular = font(1);
    const bold = font(2, 700);
    if (!regular.fontFace) throw new Error("missing fixture metadata");
    regular.fontFace = { ...regular.fontFace, sampleCoverage: "" };
    expect(fontFamilyCards([regular, bold])[0]?.asset).toBe(bold);
  });
});
