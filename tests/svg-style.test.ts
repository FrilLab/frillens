import { describe, expect, it } from "vitest";
import {
  parseSvgMotion,
  parseSvgNodes,
  safeSvgAnimation,
  safeVisualValue,
} from "../lib/assets/svg-style";

const pulse = {
  property: "opacity",
  values: ["1", "0.4", "1"],
  times: [0, 0.5, 1],
  duration: 1200,
  repeat: 20,
};

describe("computed SVG presentation", () => {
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

  it("rejects event timing and external targets in declarative animation", () => {
    function node(extra: Record<string, string> = {}) {
      const attrs: Record<string, string> = {
        attributeName: "opacity",
        values: "1;0.4;1",
        keyTimes: "0;0.5;1",
        dur: "1200ms",
        repeatCount: "20",
        calcMode: "linear",
        ...extra,
      };
      return {
        children: [],
        textContent: "",
        parentElement: { localName: "path" },
        attributes: Object.keys(attrs).map((name) => ({
          name,
          namespaceURI: null,
        })),
        getAttribute: (name: string) => attrs[name] ?? null,
      } as unknown as Element;
    }
    expect(safeSvgAnimation(node())).toBe(true);
    expect(safeSvgAnimation(node({ begin: "click" }))).toBe(false);
    expect(safeSvgAnimation(node({ href: "https://example.test" }))).toBe(
      false,
    );
    expect(safeSvgAnimation(node({ attributeName: "href" }))).toBe(false);
    expect(safeSvgAnimation(node({ repeatCount: "indefinite" }))).toBe(false);
  });
});
