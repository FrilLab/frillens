import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  measuredViewBox,
  parseSvgHint,
  resolveInlineSvgs,
  validViewBox,
} from "../lib/assets/svg/resolver";

describe("SVG resolver and reconstruction", () => {
  beforeEach(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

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
        "x".repeat(300_000),
      ]),
    ).toEqual([]);
  });

  it("preserves standalone SVG untouched without unnecessary reconstruction", () => {
    const standalone =
      '<svg xmlns="http://www.w3.org/2000/svg" width="142" height="142" viewBox="0 0 142 142" fill="none"><g filter="url(#f)"><circle cx="71" cy="65" r="59" fill="url(#g)"/></g><defs><filter id="f"><feGaussianBlur stdDeviation="4"/></filter><linearGradient id="g"><stop stop-color="#f9c685"/></linearGradient></defs></svg>';
    const resolved = resolveInlineSvgs(
      [standalone],
      [
        {
          color: "rgb(0, 0, 0)",
          fill: "none",
          stroke: "none",
          nodes: [
            { index: 0, tag: "svg", values: { fill: "none", opacity: "1" } },
            { index: 1, tag: "g", values: { filter: "url(#f)", opacity: "1" } },
            {
              index: 2,
              tag: "circle",
              values: { fill: "url(#g)", stroke: "none" },
            },
          ],
        },
      ],
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.code).toBe(standalone);
    expect(resolved[0]?.original).toBeUndefined();
    expect(resolved[0]?.reconstructed).toBe(false);
  });

  it("keeps definition-only sprites intact and resolves cross-root references", () => {
    const sprite =
      '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"><defs><g id="arrow-drop-down"><path d="M12,15.7L5.6,9.4l0.7-0.7l5.6,5.6l5.6-5.6l0.7,0.7L12,15.7z"/></g><symbol id="sprite-check" viewBox="0 0 24 24"><path d="M4 12L9 17L20 6" fill="none" stroke="currentColor" stroke-width="2"/></symbol></defs></svg>';
    const consumer =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" style="color:#1186ce"><use href="#sprite-check" width="24" height="24"/></svg>';

    const resolved = resolveInlineSvgs(
      [sprite, consumer],
      [{}, { color: "rgb(17, 134, 206)" }],
    );
    expect(resolved).toHaveLength(2);
    expect(resolved.find((r) => r.name === "sprite.svg")?.code).toBe(sprite);
    const consumerResolved = resolved.find((r) => !r.name);
    expect(consumerResolved?.code).toContain("sprite-check");
    expect(consumerResolved?.original).toBe(consumer);
  });

  it("does not resolve a same-document dependency through an ambiguous ID", () => {
    const definitions =
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="page-gradient"><stop stop-color="#1186ce"/></linearGradient></defs></svg>';
    const consumer =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="url(#page-gradient)"/></svg>';

    const resolved = resolveInlineSvgs([definitions, consumer], [], {
      ambiguousIds: ["page-gradient"],
    });

    expect(resolved.find((item) => item.original === consumer)).toMatchObject({
      original: consumer,
      dependencyStatus: "missing_symbol",
      diagnostic: { reason: "missing_symbol" },
    });
  });

  it("reconstructs CSS-dependent progress ring without overwriting valid fill=none and retains cyclic diagnostic", () => {
    const ring =
      '<svg xmlns="http://www.w3.org/2000/svg" class="progress-fixture" viewBox="0 0 56 56"><path class="progress-ring" fill="none" d="M28 8 A20 20 0 1 0 28.01 8"/></svg>';
    const cycle =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><g id="c"><use href="#c"/></g></defs><use href="#c"/></svg>';
    const resolved = resolveInlineSvgs(
      [ring, cycle],
      [
        {
          color: "rgb(17, 134, 206)",
          nodes: [
            { index: 0, tag: "svg", values: { color: "rgb(17, 134, 206)" } },
            {
              index: 1,
              tag: "path",
              values: {
                fill: "none",
                stroke: "rgb(17, 134, 206)",
                "stroke-width": "4px",
                "stroke-linecap": "round",
              },
            },
          ],
        },
        {},
      ],
    );

    expect(resolved[0]?.reconstructed).toBe(true);
    expect(resolved[0]?.code).toContain('fill="none"');
    expect(resolved[0]?.code).toContain('stroke="rgb(17, 134, 206)"');
    expect(resolved[0]?.code).toContain('stroke-width="4px"');
    expect(resolved[1]?.diagnostic?.status).toBe("rendering_failed");
    expect(resolved[1]?.diagnostic?.reason).toBe("cyclic_reference");
  });
});
