import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseSvgMotion,
  safeSvgAnimation,
  validateAnimationElement,
} from "../lib/assets/svg/animation";
import {
  parseSvgNodes,
  safeVisualValue,
  sanitizeSvgStylesheet,
} from "../lib/assets/svg/styles";

const pulse = {
  property: "opacity",
  values: ["1", "0.4", "1"],
  times: [0, 0.5, 1],
  duration: 1200,
  repeat: 20,
};

describe("computed SVG presentation and animation security", () => {
  let doc: Document;

  beforeEach(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    doc = dom.window.document;
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts resolved paint and stroke widths but rejects external references", () => {
    expect(
      parseSvgNodes([
        {
          index: 1,
          tag: "path",
          values: {
            fill: "none",
            stroke: "rgb(4, 170, 109)",
            "stroke-width": "4px",
            mask: "url(https://example.test/a)",
            "clip-path": "url(#clip)",
            onclick: "alert(1)",
          },
          motion: [pulse],
        },
      ]),
    ).toEqual([
      {
        index: 1,
        tag: "path",
        values: {
          fill: "none",
          stroke: "rgb(4, 170, 109)",
          "stroke-width": "4px",
          "clip-path": "url(#clip)",
        },
        motion: [pulse],
      },
    ]);
    expect(safeVisualValue("var(--private)")).toBeNull();
    expect(safeVisualValue("url(#local)")).toBe("url(#local)");
  });

  it("rejects unsupported animation targets, timing and values", () => {
    expect(parseSvgMotion(pulse)).toEqual(pulse);
    expect(parseSvgMotion({ ...pulse, property: "href" })).toBeNull();
    expect(parseSvgMotion({ ...pulse, repeat: Infinity })).toBeNull();
    expect(parseSvgMotion({ ...pulse, duration: 10 })).toBeNull();
    expect(parseSvgMotion({ ...pulse, times: [0, 0, 1] })).toBeNull();
    expect(parseSvgMotion({ ...pulse, values: ["1", "2", "1"] })).toBeNull();
  });

  it("rejects event timing and external targets in real XML animation elements", () => {
    function node(tag: string, extra: Record<string, string> = {}) {
      const el = doc.createElementNS("http://www.w3.org/2000/svg", tag);
      const attrs: Record<string, string> = {
        attributeName: "opacity",
        values: "1;0.4;1",
        keyTimes: "0;0.5;1",
        dur: "1200ms",
        repeatCount: "20",
        calcMode: "linear",
        ...extra,
      };
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
      }
      const parent = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      parent.appendChild(el);
      return el;
    }

    expect(safeSvgAnimation(node("animate"))).toBe(true);
    expect(safeSvgAnimation(node("animate", { begin: "click" }))).toBe(false);
    expect(
      safeSvgAnimation(node("animate", { href: "https://example.test" })),
    ).toBe(false);
    expect(safeSvgAnimation(node("animate", { attributeName: "href" }))).toBe(
      false,
    );
    expect(
      safeSvgAnimation(node("animate", { repeatCount: "indefinite" })),
    ).toBe(false);

    expect(
      validateAnimationElement(node("animate", { attributeName: "href" })).safe,
    ).toBe(false);
    expect(
      validateAnimationElement(
        node("set", { attributeName: "onbegin", to: "alert(1)" }),
      ).safe,
    ).toBe(false);
    expect(
      validateAnimationElement(node("animate", { begin: "btn.click" })).safe,
    ).toBe(false);
    expect(
      validateAnimationElement(
        node("animate", {
          attributeName: "fill",
          values: "url(https://evil.test/#g)",
        }),
      ).safe,
    ).toBe(false);
  });

  it("strips dangerous CSS @import, @font-face, and escaped URLs using css-tree", () => {
    const res = sanitizeSvgStylesheet(`
      @import url("https://evil.test/a.css");
      @font-face { font-family: x; src: url("https://evil.test/f.woff2"); }
      .ring { stroke: #1186ce; fill: none; }
      .bad { fill: \\75\\72\\6c ("https://evil.test/b"); }
    `);
    expect(res.safe).toBe(false);
    expect(res.css).toContain(".ring");
    expect(res.css).not.toContain("evil.test");
    expect(res.css).not.toContain("@import");
    expect(res.css).not.toContain("@font-face");
  });
});
