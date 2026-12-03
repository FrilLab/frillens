import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  ELEMENT_SCAN,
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

describe("conditional CSS rule matching", () => {
  it("does not descend into inactive media or supports rules", () => {
    function style(color = "") {
      return {
        length: 0,
        cssText: "",
        getPropertyValue: (name: string) => (name === "color" ? color : ""),
        getPropertyPriority: () => "",
      };
    }

    class StyleRule {
      selectorText = ".target";
      style: ReturnType<typeof style>;
      constructor(color: string) {
        this.style = style(color);
      }
    }

    class MediaRule {
      constructor(
        public conditionText: string,
        public cssRules: StyleRule[],
      ) {}
    }

    class SupportsRule {
      constructor(
        public conditionText: string,
        public cssRules: StyleRule[],
      ) {}
    }

    const document = {
      styleSheets: [
        {
          disabled: false,
          media: { mediaText: "" },
          cssRules: [
            new StyleRule("black"),
            new MediaRule("active", [new StyleRule("green")]),
            new MediaRule("inactive", [new StyleRule("red")]),
            new SupportsRule("active", [new StyleRule("blue")]),
            new SupportsRule("inactive", [new StyleRule("orange")]),
          ],
        },
      ],
    };

    class SelectedElement {
      ownerDocument = document;
      localName = "div";
      children = [];
      parentElement = null;
      shadowRoot = null;
      style = style();
      getRootNode = () => document;
      matches = () => true;
      getAttribute = () => null;
      getBoundingClientRect = () => ({ x: 0, y: 0, width: 10, height: 10 });
    }

    const result = parseElementDetails(
      runInNewContext(ELEMENT_SCAN, {
        $0: new SelectedElement(),
        document,
        Element: SelectedElement,
        HTMLElement: SelectedElement,
        SVGElement: class {},
        SVGSVGElement: class {},
        CSSStyleRule: StyleRule,
        CSSMediaRule: MediaRule,
        CSSSupportsRule: SupportsRule,
        matchMedia: (condition: string) => ({
          matches: condition === "active",
        }),
        CSS: { supports: (condition: string) => condition === "active" },
        getComputedStyle: () => style(),
      }),
    );
    expect(result?.rules.map((rule) => rule.declarations.color)).toEqual([
      "black",
      "green",
      "blue",
    ]);
    expect(result?.rules.map((rule) => rule.context)).toEqual([
      undefined,
      "@media active",
      "@supports active",
    ]);
  });
});
