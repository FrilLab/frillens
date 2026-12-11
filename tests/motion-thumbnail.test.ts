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

  it("recovers a transparent hover arrow without changing the original", async () => {
    const source =
      '<svg fill="white" viewBox="0 0 12 20" xmlns="http://www.w3.org/2000/svg" class="size-5 cursor-pointer none md:block opacity-0 group-hover/container:opacity-100" opacity="0" display="block" font-size="16px" width="12" height="20"><path fill-rule="evenodd" clip-rule="evenodd" d="M3.00439 0C3.09224 0 3.18009 0.0390432 3.26794 0.117131L11.8946 9.69253C11.9649 9.77713 12 9.87799 12 9.99512C12 10.1122 11.9649 10.2131 11.8946 10.2977L3.26794 19.8731C3.19766 19.9577 3.10835 20 3 20C2.89165 20 2.80234 19.9577 2.73206 19.8731L0.105418 16.9546C0.0351392 16.8765 0 16.7773 0 16.6569C0 16.5365 0.0351392 16.4373 0.105418 16.3592L5.83309 9.99512L0.105418 3.63104C0.0351392 3.55295 0 3.45372 0 3.33333C0 3.21295 0.0351392 3.11371 0.105418 3.03563L2.73206 0.117131C2.81991 0.0390432 2.91069 0 3.00439 0Z" fill="rgb(255, 255, 255)" font-size="16px"/></svg>';
    const original = new Blob([source], { type: "image/svg+xml" });
    const signal = new AbortController().signal;
    const sample = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const result = await resolveSvgDisplay(original, signal, sample);
    expect(await result.poster.text()).toContain('opacity="1"');
    expect(await result.poster.text()).toContain('fill="rgb(255, 255, 255)"');
    expect(await original.text()).toBe(source);
    expect(result.playable).toBe(false);
    expect(result.animated).toBe(false);
    expect(sample).toHaveBeenCalledTimes(2);

    const visible = vi.fn().mockResolvedValue(true);
    expect((await resolveSvgDisplay(original, signal, visible)).poster).toBe(
      original,
    );
    const stillBlank = vi.fn().mockResolvedValue(false);
    expect((await resolveSvgDisplay(original, signal, stillBlank)).poster).toBe(
      original,
    );
    const unknown = vi.fn().mockResolvedValue(null);
    expect((await resolveSvgDisplay(original, signal, unknown)).poster).toBe(
      original,
    );
  });

  it.each([
    ['visibility="hidden"', 'visibility="visible"'],
    ['display="none"', 'display="inline"'],
    ['opacity="0%"', 'opacity="1"'],
    ['fill-opacity="0"', 'fill-opacity="1"'],
    ['stroke-opacity=".0"', 'stroke-opacity="1"'],
  ])("recovers explicit single-shape visibility %s", async (before, after) => {
    const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path ${before} fill="none" stroke="white" d="M0 0L20 20"/></svg>`;
    expect(await inspectSvgMotion(source).hiddenVisibility?.text()).toContain(
      after,
    );
  });

  it("preserves hidden layers, stylesheets and unsafe references", async () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path opacity="0" d="M0 0H20V20Z"/><path d="M0 0H10V10Z"/></svg>';
    expect(inspectSvgMotion(source).hiddenVisibility).toBeNull();
    const rootHidden = source.replace("<svg ", '<svg opacity="0" ');
    const recovered =
      await inspectSvgMotion(rootHidden).hiddenVisibility?.text();
    expect(recovered).toContain('opacity="1"');
    expect(recovered).toContain('<path opacity="0"');
    expect(
      inspectSvgMotion(rootHidden.replace("<path ", '<path style="opacity:0" '))
        .hiddenVisibility,
    ).toBeNull();
    expect(
      inspectSvgMotion(rootHidden.replace("<path ", '<path onload="alert(1)" '))
        .hiddenVisibility,
    ).toBeNull();
    expect(
      inspectSvgMotion(rootHidden.replace("<path ", '<path filter="url(#x)" '))
        .hiddenVisibility,
    ).toBeNull();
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
