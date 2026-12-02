import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ELEMENT_SCAN,
  formatMatchedRules,
  parseElementDetails,
  reconstructCss,
  reconstructHtml,
} from "../lib/elements/inspect";
import {
  MOTION_SCAN_DOCUMENT,
  MOTION_SCAN_SELECTED,
  parseCubicBezier,
  parseMotionSnapshot,
  reconstructMotionCss,
} from "../lib/motion/inspect";

describe("Phase 5: Element CSS & SVG parity (#44, #45)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("supports extended visual properties, !important, cascade context, synthetic pseudo content, and SVG security parity", () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);

    const parsed = parseElementDetails({
      tag: "svg",
      role: "img",
      childCount: 1,
      hasShadowRoot: false,
      x: 10,
      y: 20,
      width: 48,
      height: 48,
      styles: {
        display: "flex",
        "aspect-ratio": "1 / 1",
        "object-fit": "contain",
        filter: "blur(2px)",
        "mix-blend-mode": "multiply",
        "transform-origin": "center",
      },
      before: {
        content: '""',
        display: "inline-block",
      },
      after: {},
      inherited: {},
      customProperties: {},
      rules: [
        {
          selector: ".box",
          declarations: { opacity: "0.9", filter: "blur(2px)" },
          important: ["opacity"],
          context: "@layer theme",
        },
      ],
      inaccessible: 1,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#1186ce"/></svg>',
    });

    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected parsed details");
    expect(parsed.styles["aspect-ratio"]).toBe("1 / 1");
    expect(parsed.styles["mix-blend-mode"]).toBe("multiply");
    expect(parsed.before.content).toBe('""');
    expect(parsed.svgExportAllowed).toBe(true);

    const matched = formatMatchedRules(parsed);
    expect(matched).toContain("/* Rule 1 (@layer theme): .box */");
    expect(matched).toContain("opacity: 0.9 !important;");
    expect(matched).toContain("Partial cascade: 1");

    const css = reconstructCss(parsed);
    expect(css).toContain(".inspected-element, svg {");
    expect(css).toContain(".inspected-element, svg::before {");
    const html = reconstructHtml(parsed);
    expect(html).toContain("<svg");

    // Unsafe SVG (foreignObject/script) is blocked by shared SVG pipeline
    const restricted = parseElementDetails({
      tag: "svg",
      childCount: 1,
      styles: {},
      before: {},
      after: {},
      inherited: {},
      customProperties: {},
      rules: [],
      inaccessible: 0,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"/></svg>',
    });
    expect(restricted?.svgExportAllowed).toBe(false);
    expect(restricted?.svg).toBe("");
    expect(ELEMENT_SCAN).toContain("CSSLayerBlockRule");
  });
});

describe("Phase 5: Motion keyframe, precision, easing & identity fidelity (#46)", () => {
  it("preserves sub-percent offsets, per-keyframe easing, pseudo targets, playbackRate, and non-bezier curves", () => {
    const snapshot = parseMotionSnapshot({
      scope: "document",
      reducedMotion: false,
      inaccessibleKeyframes: 0,
      animations: [
        {
          id: "motion-1",
          authorId: "dup-id",
          name: "multi-offset",
          kind: "css-animation",
          targetTag: "div",
          pseudoElement: "::before",
          playState: "running",
          durationMs: 1000,
          delayMs: 100,
          iterations: "infinite",
          direction: "alternate",
          fillMode: "both",
          easing: "steps(4, end)",
          playbackRate: 1.5,
          timelineType: "scroll",
          currentTimeMs: 250,
          progress: 0.25,
          keyframes: [
            {
              offset: 0.005,
              easing: "ease-in",
              properties: { opacity: "0.2" },
            },
            {
              offset: 0.505,
              easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
              properties: { opacity: "0.8" },
            },
            {
              offset: 1,
              easing: "linear",
              properties: { opacity: "1" },
            },
          ],
        },
      ],
      transitions: [],
    });

    const anim = snapshot?.animations[0];
    expect(anim).toBeDefined();
    if (!anim) throw new Error("missing animation");
    expect(anim.keyframes[0]?.offset).toBe(0.005);
    expect(anim.keyframes[1]?.offset).toBe(0.505);
    expect(parseCubicBezier(anim.easing)).toBeNull(); // steps() not falsified

    const css = reconstructMotionCss(anim);
    expect(css).toContain("0.5% {");
    expect(css).toContain("50.5% {");
    expect(css).toContain("animation-timing-function: ease-in;");
    expect(css).toContain(
      "animation-timing-function: cubic-bezier(0.2, 0.8, 0.2, 1);",
    );
    expect(css).toContain(".inspected-motion-target::before {");
    expect(css).toContain("scroll-driven timeline observed");
    expect(css).toContain("playbackRate = 1.5");
  });

  it("handles comma keyframe selectors, last-wins duplicate keyframes, and subtree transitions in scan scripts", () => {
    expect(MOTION_SCAN_DOCUMENT).toContain('kf.keyText.split(",")');
    expect(MOTION_SCAN_DOCUMENT).toContain(
      "cssKeyframes.set(rule.name, frames)",
    );
    expect(MOTION_SCAN_SELECTED).toContain("createTreeWalker(scanRoot");
  });
});
