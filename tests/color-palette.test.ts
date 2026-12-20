import { describe, expect, it } from "vitest";
import {
  exportColors,
  formatColor,
  formatColorList,
} from "../lib/colors/color-export";
import { parseColorSnapshot } from "../lib/colors/color-session";
import { parseColor } from "../lib/colors/color-value";
import {
  buildPalette,
  filterColors,
  MAX_PALETTE_COLORS,
  searchColors,
  sortColors,
} from "../lib/colors/palette";
import type { ColorSnapshot } from "../types/color";

const snapshot = (value: Partial<ColorSnapshot>): ColorSnapshot => ({
  observations: [],
  variables: [],
  uses: [],
  limited: false,
  ...value,
});

const sample = buildPalette(
  snapshot({
    observations: [
      { property: "color", value: "rgb(24, 24, 27)", count: 5 },
      { property: "background-color", value: "rgb(17, 134, 206)", count: 3 },
      {
        property: "background-image",
        value: "linear-gradient(rgb(17, 134, 206), rgb(17, 134, 206))",
        count: 1,
      },
      {
        property: "border-color",
        value: "color(display-p3 1 0 0)",
        count: 1,
      },
      { property: "fill", value: "rgb(255, 205, 73)", count: 2 },
      {
        property: "box-shadow",
        value: "rgba(0, 0, 0, 0.12) 0px 1px 2px 0px",
        count: 2,
      },
      { property: "background-color", value: "rgba(1, 2, 3, 0)", count: 9 },
    ],
    variables: [
      { name: "--brand", value: "#1186ce" },
      { name: "--unused", value: "hotpink" },
      { name: "--same-as-text", value: "#18181b" },
    ],
    uses: [
      {
        name: "--brand",
        value: "#1186ce",
        property: "background-color",
        computed: "rgb(17, 134, 206)",
      },
      // Overridden declaration: the variable did not supply the used color.
      {
        name: "--unused",
        value: "hotpink",
        property: "color",
        computed: "rgb(24, 24, 27)",
      },
    ],
  }),
);
const css = (colors: readonly { css: string }[]) => colors.map((c) => c.css);
const find = (value: string) => {
  const item = sample.colors.find((color) => color.css === value);
  if (!item) throw new Error(`missing ${value}`);
  return item;
};

describe("color palette", () => {
  it("merges duplicates and counts element/property observations", () => {
    const brand = find("#1186ce");
    expect(brand.usageCount).toBe(4);
    expect(brand.properties).toEqual(["background-color", "background-image"]);
    expect(brand.groups).toEqual(["background"]);
    expect(css(sample.colors)).not.toContain("rgba(1, 2, 3, 0)");
  });

  it("separates applied colors from declared variables", () => {
    expect(css(filterColors(sample.colors, "all"))).not.toContain("#ff69b4");
    const unused = find("#ff69b4");
    expect(unused).toMatchObject({
      usageCount: 0,
      variables: [],
      declaredBy: ["--unused"],
    });
    expect(css(filterColors(sample.colors, "variables")).sort()).toEqual([
      "#1186ce",
      "#18181b",
      "#ff69b4",
    ]);
    expect(find("#1186ce").variables).toEqual(["--brand"]);
    expect(find("#18181b").variables).toEqual([]);
  });

  it("filters by usage category", () => {
    const only = (filter: Parameters<typeof filterColors>[1]) =>
      css(filterColors(sample.colors, filter));
    expect(only("text")).toEqual(["#18181b"]);
    expect(only("background")).toEqual(["#1186ce"]);
    expect(only("border")).toEqual(["color(display-p3 1 0 0)"]);
    expect(only("svg")).toEqual(["#ffcd49"]);
    expect(only("effects")).toEqual(["rgba(0, 0, 0, 0.12)"]);
  });

  it("sorts by usage, hue with neutrals last, and lightness", () => {
    const applied = filterColors(sample.colors, "all");
    expect(css(sortColors(applied, "usage")).slice(0, 2)).toEqual([
      "#18181b",
      "#1186ce",
    ]);
    expect(css(sortColors(applied, "hue"))).toEqual([
      "color(display-p3 1 0 0)",
      "#ffcd49",
      "#1186ce",
      "#18181b",
      "rgba(0, 0, 0, 0.12)",
    ]);
    const lightness = sortColors(applied, "lightness").map((c) => c.lightness);
    expect(lightness).toEqual([...lightness].sort((a, b) => b - a));
  });

  it("searches notations, properties and variables", () => {
    expect(css(searchColors(sample.colors, "1186CE"))).toEqual(["#1186ce"]);
    expect(css(searchColors(sample.colors, "17, 134"))).toEqual(["#1186ce"]);
    expect(css(searchColors(sample.colors, "--brand"))).toEqual(["#1186ce"]);
    expect(css(searchColors(sample.colors, "display-p3"))).toHaveLength(1);
    expect(searchColors(sample.colors, " ")).toHaveLength(sample.colors.length);
  });

  it("bounds the retained palette to the most used colors", () => {
    const palette = buildPalette(
      snapshot({
        observations: Array.from({ length: 700 }, (_, index) => ({
          property: "color",
          value: `rgb(${index % 256}, ${Math.floor(index / 256)}, 9)`,
          count: index + 1,
        })),
      }),
    );
    expect(palette.colors).toHaveLength(MAX_PALETTE_COLORS);
    expect(palette.limited).toBe(true);
    expect(palette.colors[0]?.usageCount).toBe(700);
  });

  it("reports unconvertible values without inventing a color", () => {
    const palette = buildPalette(
      snapshot({
        variables: [
          { name: "--mix", value: "color-mix(in srgb, red, blue)" },
          { name: "--current", value: "currentColor" },
        ],
      }),
    );
    expect(palette).toEqual({ colors: [], skipped: 2, limited: false });
  });
});

describe("color export", () => {
  it("writes generated CSS names and lossless values", async () => {
    const { blob, filename } = exportColors(
      [
        find("#1186ce"),
        find("rgba(0, 0, 0, 0.12)"),
        find("color(display-p3 1 0 0)"),
      ],
      "css",
      "hsl",
    );
    expect(filename).toBe("frillens-colors.css");
    expect(await blob.text()).toBe(
      ":root {\n  --color-1: #1186ce;\n  --color-2: rgba(0, 0, 0, 0.12);\n  --color-3: color(display-p3 1 0 0);\n}\n",
    );
  });

  it("exports JSON with only established variable names", async () => {
    const { blob } = exportColors(
      [
        find("#1186ce"),
        find("#18181b"),
        find("#ff69b4"),
        find("color(display-p3 1 0 0)"),
      ],
      "json",
      "hex",
    );
    expect(JSON.parse(await blob.text())).toEqual({
      colors: [
        {
          hex: "#1186CE",
          rgb: "rgb(17, 134, 206)",
          hsl: "hsl(202.9, 84.8%, 43.7%)",
          alpha: 1,
          usageCount: 4,
          sources: ["background-color", "background-image"],
          variables: ["--brand"],
        },
        {
          hex: "#18181B",
          rgb: "rgb(24, 24, 27)",
          hsl: "hsl(240, 6%, 10%)",
          alpha: 1,
          usageCount: 5,
          sources: ["color"],
        },
        {
          hex: "#FF69B4",
          rgb: "rgb(255, 105, 180)",
          hsl: "hsl(330, 100%, 70.6%)",
          alpha: 1,
          usageCount: 0,
          sources: [],
          variables: ["--unused"],
        },
        {
          value: "color(display-p3 1 0 0)",
          alpha: 1,
          usageCount: 1,
          sources: ["border-color"],
        },
      ],
    });
  });

  it("writes plain text in the selected format", async () => {
    const colors = [find("#1186ce"), find("color(display-p3 1 0 0)")];
    expect(formatColorList(colors, "rgb")).toBe(
      "rgb(17, 134, 206)\ncolor(display-p3 1 0 0)",
    );
    expect(await exportColors(colors, "text", "hex").blob.text()).toBe(
      "#1186CE\ncolor(display-p3 1 0 0)\n",
    );
  });

  it("cannot carry page-supplied stylesheet text into an export", async () => {
    const hostile = parseColorSnapshot({
      observations: [
        { property: "color", value: "red;}body{display:none", count: 1 },
        { property: "color", value: "rgb(1, 2, 3)", count: 1 },
        { property: "color", value: "rgb(1, 2, 3)", count: Number.NaN },
        { property: "position", value: "rgb(9, 9, 9)", count: 1 },
        null,
      ],
      variables: [
        { name: "--x;}*{color:red", value: "red" },
        { name: "--ok", value: "#010203" },
      ],
      uses: [
        { name: "--a\n", value: "red", property: "color", computed: "red" },
      ],
    });
    const palette = buildPalette(hostile);
    expect(css(palette.colors)).toEqual(["#010203"]);
    expect(hostile.variables).toEqual([{ name: "--ok", value: "#010203" }]);
    expect(hostile.uses).toEqual([]);
    for (const type of ["css", "json", "text"] as const)
      expect(
        await exportColors(palette.colors, type, "hex").blob.text(),
      ).not.toMatch(/display|\*/);
  });

  it("reparses every formatted value to the same color", () => {
    for (const color of sample.colors)
      for (const format of ["hex", "rgb", "hsl"] as const) {
        const parsed = parseColor(formatColor(color, format));
        expect(parsed.status === "ok" && parsed.color.key).toBe(color.key);
      }
  });
});
