import { describe, expect, it } from "vitest";
import {
  formatInheritedStyles,
  formatMatchedRules,
  parseElementDetails,
  reconstructCss,
  reconstructHtml,
} from "../lib/elements/inspect";

describe("element inspection projection", () => {
  it("returns only allowlisted CSS, custom properties, inherited styles, and safe dimensions", () => {
    const result = parseElementDetails({
      tag: "button",
      role: "button",
      childCount: 2,
      hasShadowRoot: false,
      x: 12.345,
      y: 24.5,
      width: 123.456,
      height: 40,
      styles: {
        color: "rgb(1, 2, 3)",
        "background-image": "url(https://example.test/private)",
        content: "private input",
        display: "flex",
      },
      before: { color: "red; }" },
      inherited: {
        color: "rgb(10, 20, 30)",
        "font-size": "16px",
        display: "block",
      },
      customProperties: {
        "--accent": "#1186ce",
        "--bad": "url(https://evil.test)",
        notACustomProp: "123",
      },
      rules: [
        {
          selector: "#sample",
          declarations: { opacity: "0.5", "background-image": "url(x)" },
        },
        { opacity: "0.8" },
      ],
      inaccessible: 2,
    });
    expect(result).toMatchObject({
      tag: "button",
      role: "button",
      childCount: 2,
      x: 12.35,
      y: 24.5,
      width: 123.46,
      styles: { color: "rgb(1, 2, 3)", display: "flex" },
      before: {},
      inherited: { color: "rgb(10, 20, 30)", "font-size": "16px" },
      customProperties: { "--accent": "#1186ce" },
      rules: [
        { selector: "#sample", declarations: { opacity: "0.5" } },
        { selector: "matched", declarations: { opacity: "0.8" } },
      ],
      inaccessible: 2,
    });
    if (!result) throw new Error("missing details");
    const css = reconstructCss(result);
    expect(css).toContain(":root");
    expect(css).toContain("--accent: #1186ce;");
    expect(css).toContain(".inspected-element");
    expect(css).not.toContain("private");
    expect(formatMatchedRules(result)).toContain("/* Rule 1: #sample */");
    expect(formatInheritedStyles(result)).toContain("font-size: 16px;");
    const html = reconstructHtml(result);
    expect(html).toContain('<button class="inspected-element" role="button">');
    expect(html).toContain("synthetic placeholder (2 children)");
  });

  it("rejects invalid selection", () => {
    expect(parseElementDetails({ unavailable: true })).toBeNull();
    expect(parseElementDetails({ tag: "<script>" })).toBeNull();
  });
});
