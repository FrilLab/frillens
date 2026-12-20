import { Color } from "three";
import { describe, expect, it } from "vitest";
import { formatColor } from "../lib/colors/color-export";
import { extractColors, parseColor } from "../lib/colors/color-value";
import { NAMED_COLORS } from "../lib/colors/named-colors";
import type { ColorFormat, PaletteColor } from "../types/color";

function color(value: string) {
  const parsed = parseColor(value);
  if (parsed.status !== "ok") throw new Error(`${value}: ${parsed.status}`);
  return parsed.color;
}

function formatted(value: string, format: ColorFormat) {
  return formatColor(
    {
      ...color(value),
      usageCount: 1,
      properties: [],
      groups: [],
      variables: [],
      declaredBy: [],
    } satisfies PaletteColor,
    format,
  );
}

describe("color normalization", () => {
  it("gives equivalent notations one identity", () => {
    for (const equivalents of [
      [
        "#f00",
        "#FF0000",
        "#f00f",
        "red",
        "RED",
        "rgb(255, 0, 0)",
        "rgb(255 0 0)",
        "rgb(100% 0% 0%)",
        "rgba(255, 0, 0, 1)",
        "rgb(255 0 0 / 100%)",
        "hsl(0, 100%, 50%)",
        "hsl(0deg 100% 50%)",
        "hsl(1turn 100% 50%)",
        "hsla(360, 100%, 50%, 1)",
        "hwb(0 0% 0%)",
        "color(srgb 1 0 0)",
        "color(srgb-linear 1 0 0)",
        "oklch(0.62796 0.25768 29.2339)",
        "oklab(0.62796 0.22486 0.12585)",
        "lab(54.2917 80.8125 69.8851)",
        "lch(54.2917 106.8390 40.8526)",
        "color(xyz-d65 0.4123908 0.2126390 0.0193308)",
      ],
      ["#1186ce80", "rgba(17, 134, 206, 0.5)", "rgb(17 134 206 / 50%)"],
      ["hwb(0 60% 60%)", "gray", "grey", "#808080"],
      ["hsl(120 100% 25%)", "green", "rgb(0 128 0)"],
      ["hsl(none 0% 100%)", "white", "oklab(1 0 0)", "lab(100 none none)"],
    ]) {
      expect(new Set(equivalents.map((value) => color(value).key)).size).toBe(
        1,
      );
    }
    expect(color("#f00").css).toBe("#ff0000");
  });

  it("preserves alpha as part of the identity and of every format", () => {
    expect(color("rgb(0 0 0 / 0.12)").key).not.toBe(color("#000").key);
    expect(color("rgb(0 0 0 / 0.123)").alpha).toBe(0.123);
    expect(color("rgb(0 0 0 / 12%)").alpha).toBe(0.12);
    expect(color("rgb(0 0 0 / 5)").alpha).toBe(1);
    expect(formatted("rgba(17, 134, 206, 0.5)", "hex")).toBe("#1186CE80");
    expect(formatted("rgba(17, 134, 206, 0.5)", "rgb")).toBe(
      "rgba(17, 134, 206, 0.5)",
    );
    expect(formatted("rgba(255, 0, 0, 0.5)", "hsl")).toBe(
      "hsla(0, 100%, 50%, 0.5)",
    );
  });

  it("recognizes fully transparent colors in any notation", () => {
    for (const value of [
      "transparent",
      "rgba(0, 0, 0, 0)",
      "#ffffff00",
      "oklch(0.7 0.3 150 / 0)",
    ])
      expect(color(value).alpha).toBe(0);
  });

  it("preserves wide-gamut colors instead of clipping them to sRGB", () => {
    const p3 = color("color(display-p3 1 0 0)");
    expect(p3.rgb).toBeNull();
    expect(p3.css).toBe("color(display-p3 1 0 0)");
    expect(p3.key).not.toBe(color("red").key);
    expect(p3.key).toBe(color("oklch(0.64857 0.29947 28.9567)").key);
    for (const format of ["hex", "rgb", "hsl"] as const)
      expect(formatted("oklch(70% 0.3 150 / .5)", format)).toBe(
        "oklch(0.7 0.3 150 / 0.5)",
      );
    for (const value of [
      "color(rec2020 0 1 0)",
      "color(prophoto-rgb 0 1 0)",
      "color(a98-rgb 0 1 0)",
      "lab(50 120 -120)",
    ])
      expect(color(value).rgb).toBeNull();
    // Wide spaces can still describe ordinary sRGB colors.
    expect(color("color(display-p3 0.5 0.5 0.5)").css).toBe("#808080");
    expect(color("color(xyz 0 0 0)").css).toBe("#000000");
  });

  it("separates unresolved and unsupported values from invalid ones", () => {
    for (const value of [
      "currentColor",
      "var(--brand)",
      "rgb(var(--channels))",
      "CanvasText",
      "inherit",
      "light-dark(red, blue)",
    ])
      expect(parseColor(value).status).toBe("unresolved");
    for (const value of [
      "color-mix(in srgb, red, blue)",
      "rgb(from red r g b)",
      "rgb(calc(1 + 2) 0 0)",
      "device-cmyk(0 1 1 0)",
      "color(--custom 1 0 0)",
    ])
      expect(parseColor(value).status).toBe("unsupported");
    for (const value of [
      "",
      "nope",
      "#12345",
      "#ggg",
      "210 40% 98%",
      "rgb(1, 2)",
      "rgb(1 2 3 4 5)",
      "url(https://example.test/secret)",
      "red; } body { display: none",
      "x".repeat(5000),
    ])
      expect(parseColor(value).status).toBe("invalid");
  });

  it("formats HSL that restores the exact 8-bit color", () => {
    expect(formatted("#1186ce", "rgb")).toBe("rgb(17, 134, 206)");
    for (let index = 0; index < 4000; index++) {
      const seed = (index * 2654435761) >>> 8;
      const hex = `#${(seed & 0xffffff).toString(16).padStart(6, "0")}`;
      expect(color(formatted(hex, "hsl")).css).toBe(hex);
    }
  });

  it("covers every CSS named color", () => {
    const names = Object.entries(Color.NAMES);
    expect(NAMED_COLORS.size).toBe(names.length);
    for (const [name, value] of names)
      expect(color(name).css).toBe(`#${value.toString(16).padStart(6, "0")}`);
  });
});

describe("color extraction", () => {
  const css = (value: string) =>
    extractColors(value).colors.map((item) => item.css);

  it("keeps each gradient stop individually", () => {
    expect(
      css(
        "linear-gradient(135deg, rgb(17, 134, 206), rgba(255, 0, 0, 0.5) 50%, rgb(17, 134, 206)), repeating-radial-gradient(circle at 50% 50%, oklch(0.7 0.3 150) 0px, rgb(0, 0, 0) 10px), conic-gradient(from 90deg in oklch longer hue, rgb(255, 205, 73) 0deg, rgb(24, 24, 27) 1turn), none",
      ),
    ).toEqual([
      "#1186ce",
      "rgba(255, 0, 0, 0.5)",
      "oklch(0.7 0.3 150)",
      "#000000",
      "#ffcd49",
      "#18181b",
    ]);
  });

  it("reads every shadow layer without treating syntax as a failure", () => {
    const result = extractColors(
      "rgba(0, 0, 0, 0.12) 0px 1px 2px 0px, lab(50 40 30) 0px 0px 0px 1px inset",
    );
    expect(result.colors).toHaveLength(2);
    expect(result.skipped).toBe(0);
    expect(extractColors("none")).toEqual({ colors: [], skipped: 0 });
    expect(extractColors("color-mix(in srgb, red, blue)").skipped).toBe(1);
  });
});
