import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canPlayMotionThumbnail,
  createMotionThumbnailBudget,
  gifMotionCost,
  inspectSvgMotion,
  MOTION_THUMBNAIL_LIMITS,
  resolveSvgDisplay,
} from "../lib/assets/motion-thumbnail";
import type { Asset } from "../types/asset";

const gif = Buffer.from(
  "R0lGODlhDAAIAIEAABGGzgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAGQAAACwAAAAADAAIAAAIEgABCBxIsKDBgwgTKlzIsGHBgAAh+QQBGQABACwAAAAADAAIAIH/zUkAAAAAAAAAAAAIEgABCBxIsKDBgwgTKlzIsGHBgAA7",
  "base64",
);
const verified: Asset = {
  id: 1,
  category: "animation",
  format: "gif",
  name: "fixture.gif",
  size: gif.length,
  status: "ready",
  formatConfidence: "confirmed",
  sources: ["network"],
};

describe("motion thumbnail policy", () => {
  beforeEach(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("admits only verified GIFs and SVGs, not model or other image formats", () => {
    expect(canPlayMotionThumbnail(verified)).toBe(true);
    expect(canPlayMotionThumbnail({ ...verified, status: "loading" })).toBe(
      false,
    );
    expect(canPlayMotionThumbnail({ ...verified, format: "webp" })).toBe(false);
    expect(canPlayMotionThumbnail({ ...verified, format: "png" })).toBe(false);
    expect(canPlayMotionThumbnail({ ...verified, format: "avif" })).toBe(false);
    expect(
      canPlayMotionThumbnail({ ...verified, category: "model", format: "glb" }),
    ).toBe(false);
    expect(
      canPlayMotionThumbnail({
        ...verified,
        category: "vector",
        format: "svg",
      }),
    ).toBe(true);
  });

  it("requires complete bounded multi-frame GIF evidence", () => {
    expect(gifMotionCost(gif)).toBe(12 * 8 * 2);
    expect(gifMotionCost(gif.subarray(0, gif.length - 1))).toBeNull();
    expect(
      gifMotionCost(new Uint8Array(MOTION_THUMBNAIL_LIMITS.gifBytes + 1)),
    ).toBeNull();
    const tooLarge = Buffer.from(gif);
    tooLarge.writeUInt16LE(2048, 6);
    expect(gifMotionCost(tooLarge)).toBeNull();
  });

  it("recovers a hidden dash only in a separate validated poster", async () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -3 30 30"><path fill="none" stroke="#7fcfff" d="M1.73,12.91 8.1,19.28 22.79,4.59" stroke-width="2" stroke-dasharray="29.7833px" stroke-dashoffset="29.7833px"/></svg>';
    const result = inspectSvgMotion(source);
    expect(result.animated).toBe(false);
    expect(result.playable).toBe(false);
    expect(await result.hiddenStroke?.text()).toContain(
      'stroke-dashoffset="0"',
    );
    expect(source).toContain('stroke-dashoffset="29.7833px"');
    expect(
      inspectSvgMotion(
        source.replace(
          'stroke-dasharray="29.7833px"',
          'stroke-dasharray="2 3"',
        ),
      ).hiddenStroke,
    ).toBeNull();
  });

  it("allows only audited simple declarative motion and creates a static poster", async () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30"><circle cx="15" cy="15" r="10" opacity="0"><animate attributeName="opacity" values="0;1" dur="150ms" repeatCount="2"/></circle></svg>';
    const result = inspectSvgMotion(source);
    expect(result.playable).toBe(true);
    expect(await result.poster?.text()).toContain('opacity="1"');
    expect(await result.poster?.text()).not.toContain("<animate");
    expect(
      inspectSvgMotion(
        source.replace('attributeName="opacity"', 'attributeName="href"'),
      ).playable,
    ).toBe(false);
    expect(
      inspectSvgMotion(
        source.replace("<circle", '<circle style="filter:blur(2px)"'),
      ).playable,
    ).toBe(false);
    expect(
      inspectSvgMotion(source.replace("<circle", '<circle onload="alert(1)"'))
        .playable,
    ).toBe(false);
  });

  it("shares hidden-stroke recovery without changing source bytes", async () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -3 30 30"><path fill="none" stroke="#7fcfff" d="M1.73,12.91 8.1,19.28 22.79,4.59" stroke-width="2" stroke-dasharray="29.7833px" stroke-dashoffset="29.7833px"/></svg>';
    const original = new Blob([source], { type: "image/svg+xml" });
    const signal = new AbortController().signal;
    const sample = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const result = await resolveSvgDisplay(original, signal, sample);
    expect(await result.poster.text()).toContain('stroke-dashoffset="0"');
    expect(await original.text()).toBe(source);
    expect(result.playable).toBe(false);
    expect(sample).toHaveBeenCalledTimes(2);

    const visible = vi.fn().mockResolvedValue(true);
    expect((await resolveSvgDisplay(original, signal, visible)).poster).toBe(
      original,
    );
    expect(visible).toHaveBeenCalledOnce();
    const unknown = vi.fn().mockResolvedValue(null);
    expect((await resolveSvgDisplay(original, signal, unknown)).poster).toBe(
      original,
    );
  });

  it("caps simultaneous playback and grants a waiting card on release", () => {
    const budget = createMotionThumbnailBudget();
    const starts = Array.from({ length: 5 }, () => vi.fn());
    const stops = starts.map((start) => budget.play(1, start));
    expect(
      starts.slice(0, 4).every((start) => start.mock.calls.length === 1),
    ).toBe(true);
    expect(starts[4]).not.toHaveBeenCalled();
    stops[0]?.();
    expect(starts[4]).toHaveBeenCalledOnce();
    for (const stop of stops) stop();
    const large = budget.retain(MOTION_THUMBNAIL_LIMITS.retainedBytes);
    expect(large).not.toBeNull();
    expect(budget.retain(1)).toBeNull();
    large?.();
    expect(budget.retain(1)).not.toBeNull();
  });
});
