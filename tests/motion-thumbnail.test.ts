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

  it("recovers the reported download SVG with hidden root, hidden descendants, and non-painted bounding path", async () => {
    const source =
      '<svg stroke="rgb(215, 215, 215)" fill="rgb(215, 215, 215)" stroke-width="0" viewBox="0 0 24 24" height="24" width="24" xmlns="http://www.w3.org/2000/svg" color="rgb(215, 215, 215)" visibility="hidden" display="block" font-size="13.6px" font-weight="700"><path fill="none" d="M0 0h24v24H0z" stroke="rgb(215, 215, 215)" stroke-width="0px" visibility="hidden" font-size="13.6px" font-weight="700"/><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z" fill="rgb(215, 215, 215)" stroke="rgb(215, 215, 215)" stroke-width="0px" visibility="hidden" font-size="13.6px" font-weight="700"/></svg>';
    const original = new Blob([source], { type: "image/svg+xml" });
    const signal = new AbortController().signal;
    const sample = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const result = await resolveSvgDisplay(original, signal, sample);
    const recovered = await result.poster.text();
    expect(recovered).toContain('viewBox="0 0 24 24"');
    expect(recovered).toContain('width="24"');
    expect(recovered).toContain('height="24"');
    expect(recovered).toContain('stroke-width="0"');
    // Non-painted bounding path stays fill="none" and stroke-width="0px".
    expect(recovered).toMatch(
      /<path[^>]*fill="none"[^>]*d="M0 0h24v24H0z"[^>]*stroke-width="0px"[^>]*\/>/,
    );
    // Painted download icon path becomes visible with original color and geometry.
    expect(recovered).toMatch(
      /<path[^>]*d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"[^>]*fill="rgb\(215, 215, 215\)"[^>]*visibility="visible"[^>]*\/>/,
    );
    expect(await original.text()).toBe(source);
    expect(result.animated).toBe(false);
    expect(result.playable).toBe(false);
    expect(sample).toHaveBeenCalledTimes(2);
  });

  it("recovers nested group, multi-path inherited visibility, opacity, display, and bounding-box icons", async () => {
    const multiInherited =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" visibility="hidden"><path fill="none" d="M0 0h24v24H0z" visibility="hidden"/><path fill="#fff" d="M12 3v12" visibility="hidden"/><path fill="#fff" d="M5 18h14v2H5z" visibility="hidden"/></svg>';
    const recoveredMulti =
      await inspectSvgMotion(multiInherited).hiddenVisibility?.text();
    expect(recoveredMulti).toContain('visibility="visible"');
    expect(recoveredMulti).toMatch(/d="M12 3v12"[^>]*visibility="visible"/);
    expect(recoveredMulti).toMatch(
      /d="M5 18h14v2H5z"[^>]*visibility="visible"/,
    );
    expect(recoveredMulti).toMatch(
      /<path fill="none" d="M0 0h24v24H0z" visibility="hidden"\/>/,
    );

    const nestedGroup =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g opacity="0"><g display="none"><path fill="#fff" d="M2 2h8v8H2z"/><circle fill="#fff" cx="16" cy="16" r="4"/></g></g></svg>';
    const recoveredGroup =
      await inspectSvgMotion(nestedGroup).hiddenVisibility?.text();
    expect(recoveredGroup).toContain('<g opacity="1">');
    expect(recoveredGroup).toContain('<g display="inline">');

    const singleInHiddenGroup =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g visibility="collapse"><path fill="#fff" d="M4 4h16v16H4z"/></g></svg>';
    expect(
      await inspectSvgMotion(singleInHiddenGroup).hiddenVisibility?.text(),
    ).toContain('<g visibility="visible">');

    const transparentBounding =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="rgba(0, 0, 0, 0)" d="M0 0h24v24H0z"/><path opacity="0" fill="#fff" d="M4 4h16v16H4z"/></svg>';
    const recoveredBounding =
      await inspectSvgMotion(transparentBounding).hiddenVisibility?.text();
    expect(recoveredBounding).toContain('fill="rgba(0, 0, 0, 0)"');
    expect(recoveredBounding).toContain('opacity="1"');

    const wholeOpacity =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0"><path fill="#fff" d="M2 2h8v8H2z"/><path fill="#fff" d="M12 12h8v8h-8z"/></svg>';
    expect(
      await inspectSvgMotion(wholeOpacity).hiddenVisibility?.text(),
    ).toContain('opacity="1"');

    const wholeDisplay =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path display="none" fill="#fff" d="M2 2h8v8H2z"/><path display="none" fill="#fff" d="M12 12h8v8h-8z"/></svg>';
    const recoveredDisplay =
      await inspectSvgMotion(wholeDisplay).hiddenVisibility?.text();
    expect(recoveredDisplay).toMatch(/display="inline"[^>]*d="M2 2h8v8H2z"/);
    expect(recoveredDisplay).toMatch(/display="inline"[^>]*d="M12 12h8v8h-8z"/);
  });

  it("evaluates bounded candidates in order and supports combined stroke and visibility recovery", async () => {
    const combinedSource =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -3 30 30" visibility="hidden"><g visibility="hidden"><path visibility="hidden" fill="none" stroke="#7fcfff" d="M1.73,12.91 8.1,19.28 22.79,4.59" stroke-width="2" stroke-dasharray="29.7833px" stroke-dashoffset="29.7833px"/></g></svg>';
    const motion = inspectSvgMotion(combinedSource);
    expect(motion.hiddenStroke).not.toBeNull();
    expect(motion.hiddenVisibility).not.toBeNull();
    expect(motion.combinedRecovery).not.toBeNull();
    expect(motion.recoveryCandidates).toHaveLength(3);

    const original = new Blob([combinedSource], { type: "image/svg+xml" });
    const signal = new AbortController().signal;

    // First candidate (stroke) fails, second (visibility) fails, third (combined) succeeds.
    const sampleCombined = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const combinedResult = await resolveSvgDisplay(
      original,
      signal,
      sampleCombined,
    );
    const combinedText = await combinedResult.poster.text();
    expect(combinedText).toContain('stroke-dashoffset="0"');
    expect(combinedText).toContain('visibility="visible"');
    expect(combinedText).not.toContain('visibility="hidden"');
    expect(await original.text()).toBe(combinedSource);
    expect(sampleCombined).toHaveBeenCalledTimes(4);

    // First candidate fails with null (inconclusive), second candidate succeeds.
    const sampleFallback = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(true);
    const fallbackResult = await resolveSvgDisplay(
      original,
      signal,
      sampleFallback,
    );
    const fallbackText = await fallbackResult.poster.text();
    expect(fallbackText).toBe(await motion.recoveryCandidates[1]?.text());
    expect(fallbackText).toContain('visibility="visible"');
    expect(fallbackText).toContain('stroke-dashoffset="29.7833px"');
    expect(sampleFallback).toHaveBeenCalledTimes(3);

    // Already visible original is never replaced and candidates are never sampled.
    const sampleVisible = vi.fn().mockResolvedValue(true);
    expect(
      (await resolveSvgDisplay(original, signal, sampleVisible)).poster,
    ).toBe(original);
    expect(sampleVisible).toHaveBeenCalledOnce();

    // All candidates failing preserves the original.
    const sampleAllFail = vi.fn().mockResolvedValue(false);
    expect(
      (await resolveSvgDisplay(original, signal, sampleAllFail)).poster,
    ).toBe(original);
    expect(sampleAllFail).toHaveBeenCalledTimes(4);
  });

  it("protects intentionally hidden layers, rejects ambiguous or unsafe SVGs, and respects cancellation", async () => {
    // Inherited visibility="hidden" plus an intentionally hidden opacity="0" layer:
    // only visibility is restored; opacity="0" layer remains hidden.
    const layeredInherited =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" visibility="hidden"><path visibility="hidden" opacity="0" fill="#f00" d="M0 12h24v12H0z"/><path visibility="hidden" fill="#0f0" d="M0 0h24v12H0z"/></svg>';
    const recoveredLayered =
      await inspectSvgMotion(layeredInherited).hiddenVisibility?.text();
    expect(recoveredLayered).toContain('opacity="0"');
    expect(recoveredLayered).toMatch(
      /visibility="visible"[^>]*fill="#0f0"[^>]*d="M0 0h24v12H0z"/,
    );

    // Wrapper group hidden with an intentionally hidden child layer:
    const groupWithHiddenChild =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g opacity="0"><path display="none" fill="#f00" d="M0 12h24v12H0z"/><path fill="#0f0" d="M0 0h24v12H0z"/></g></svg>';
    const recoveredGroupChild =
      await inspectSvgMotion(groupWithHiddenChild).hiddenVisibility?.text();
    expect(recoveredGroupChild).toContain('<g opacity="1">');
    expect(recoveredGroupChild).toContain('display="none"');

    // Root opacity="0" over a group with visibility="hidden" where one child
    // explicitly overrides visibility="visible": restore only root opacity so
    // the child inheriting visibility="hidden" stays hidden.
    const rootOpacityOverVisibilityGroup =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0"><g visibility="hidden"><path visibility="visible" fill="#0f0" d="M0 0h24v12H0z"/><path fill="#f00" d="M0 12h24v12H0z"/></g></svg>';
    const recoveredVisibilityGroup = await inspectSvgMotion(
      rootOpacityOverVisibilityGroup,
    ).hiddenVisibility?.text();
    expect(recoveredVisibilityGroup).toContain('opacity="1"');
    expect(recoveredVisibilityGroup).toContain('<g visibility="hidden">');

    // Sibling hidden group alongside a visible group must not recover.
    const siblingHiddenGroup =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g opacity="0"><path fill="#f00" d="M0 12h24v12H0z"/></g><g><path fill="#0f0" d="M0 0h24v12H0z"/></g></svg>';
    expect(inspectSvgMotion(siblingHiddenGroup).hiddenVisibility).toBeNull();

    // Already-visible descendant overriding hidden root must not recover.
    const visibleOverride =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" visibility="hidden"><path visibility="hidden" fill="#f00" d="M0 12h24v12H0z"/><path visibility="visible" fill="#0f0" d="M0 0h24v12H0z"/></svg>';
    expect(inspectSvgMotion(visibleOverride).hiddenVisibility).toBeNull();

    // Ambiguous mixed suppression mechanisms across sibling shapes stay conservative.
    const mixedSuppression =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path display="none" fill="#fff" d="M0 0h10v10H0z"/><path opacity="0" fill="#fff" d="M12 12h10v10H12z"/></svg>';
    expect(inspectSvgMotion(mixedSuppression).hiddenVisibility).toBeNull();

    // Visible shape alongside a dash-hidden path does not trigger stroke recovery.
    const partialStroke =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4" fill="#fff"/><path fill="none" stroke="#7fcfff" stroke-width="2" stroke-dasharray="20" stroke-dashoffset="20" d="M2 12L10 20L22 4"/></svg>';
    expect(inspectSvgMotion(partialStroke).hiddenStroke).toBeNull();

    // Scripts, external refs, nested SVG documents, stylesheets, and over-budget SVGs stay rejected.
    const nestedSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0"><svg viewBox="0 0 24 24"><path fill="#fff" d="M0 0h24v24H0z"/></svg></svg>';
    expect(inspectSvgMotion(nestedSvg).hiddenVisibility).toBeNull();

    const scriptSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0"><script>alert(1)</script><path fill="#fff" d="M0 0h24v24H0z"/></svg>';
    expect(inspectSvgMotion(scriptSvg).hiddenVisibility).toBeNull();

    const externalRefSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0"><use href="https://example.com/icon.svg#a"/></svg>';
    expect(inspectSvgMotion(externalRefSvg).hiddenVisibility).toBeNull();

    const styleElSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0"><style>path{fill:red}</style><path d="M0 0h24v24H0z"/></svg>';
    expect(inspectSvgMotion(styleElSvg).hiddenVisibility).toBeNull();

    const tooManyElements = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" opacity="0">${'<path fill="#fff" d="M0 0h1v1H0z"/>'.repeat(MOTION_THUMBNAIL_LIMITS.svgElements)}</svg>`;
    expect(inspectSvgMotion(tooManyElements).hiddenVisibility).toBeNull();

    // Aborted recovery rejects cleanly and never returns a stale candidate.
    const abortable = new Blob(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" visibility="hidden"><path visibility="hidden" fill="#fff" d="M4 4h16v16H4z"/></svg>',
      ],
      { type: "image/svg+xml" },
    );
    const controller = new AbortController();
    const cancelDuringSample = vi.fn().mockImplementation(async () => {
      controller.abort();
      return false;
    });
    await expect(
      resolveSvgDisplay(abortable, controller.signal, cancelDuringSample),
    ).rejects.toThrow();
    expect(cancelDuringSample).toHaveBeenCalledOnce();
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
