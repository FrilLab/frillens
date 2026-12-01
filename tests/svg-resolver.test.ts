import { describe, expect, it } from "vitest";
import {
  measuredViewBox,
  parseSvgHint,
  resolveInlineSvgs,
  validViewBox,
} from "../lib/assets/svg-resolver";

describe("SVG resolver input boundaries", () => {
  it("normalizes finite viewBox coordinates", () => {
    expect(validViewBox("-2, 0, 24, 24")).toBe("-2 0 24 24");
    expect(validViewBox("0 0 0 24")).toBeNull();
    expect(validViewBox("0 0 Infinity 24")).toBeNull();
    expect(validViewBox("0 0 999999 24")).toBeNull();
    expect(validViewBox("0 0 24 24 1")).toBeNull();
  });

  it("only accepts bounded computed colors and bounds", () => {
    expect(
      parseSvgHint({
        color: "rgb(17, 134, 206)",
        fill: "url(https://example.test/image)",
        stroke: "none",
        bounds: [0, 1, 24, 16],
      }),
    ).toEqual({
      color: "rgb(17, 134, 206)",
      stroke: "none",
      bounds: [0, 1, 24, 16],
    });
    expect(
      parseSvgHint({ color: "url(#x)", bounds: [0, 0, Infinity, 2] }),
    ).toEqual({});
  });

  it("pads measured bounds for the computed stroke", () => {
    expect(
      measuredViewBox({
        bounds: [0, 0, 40, 40],
        nodes: [
          {
            index: 1,
            tag: "path",
            values: { stroke: "#04aa6d", "stroke-width": "4px" },
          },
        ],
      }),
    ).toBe("-3 -3 46 46");
  });

  it("rejects DTD and oversized source before parsing", () => {
    expect(
      resolveInlineSvgs([
        '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
        "x".repeat(65537),
      ]),
    ).toEqual([]);
  });
});
