import { describe, expect, it } from "vitest";
import {
  parseCubicBezier,
  parseMotionSnapshot,
  reconstructMotionCss,
} from "../lib/motion/inspect";

describe("motion inspector projection", () => {
  it("parses animations, keyframes, transitions, and reduced motion safely", () => {
    const snapshot = parseMotionSnapshot({
      scope: "document",
      reducedMotion: true,
      inaccessibleKeyframes: 1,
      animations: [
        {
          id: "pulse",
          name: "pulseAnim",
          kind: "css-animation",
          targetTag: "div",
          playState: "running",
          durationMs: 1200,
          delayMs: 150,
          iterations: "infinite",
          direction: "alternate",
          fillMode: "both",
          easing: "cubic-bezier(0.4, 0, 0.2, 1)",
          currentTimeMs: 600,
          progress: 0.5,
          keyframes: [
            {
              offset: 0,
              easing: "ease-out",
              properties: {
                opacity: "0.2",
                "background-image": "url(https://evil.test/x)",
              },
            },
            {
              offset: 1,
              easing: "ease-out",
              properties: {
                opacity: "1",
                transform: "scale(1.1)",
              },
            },
          ],
        },
      ],
      transitions: [
        {
          targetTag: "button",
          property: "transform",
          durationMs: 250,
          delayMs: 0,
          easing: "ease",
        },
      ],
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.reducedMotion).toBe(true);
    expect(snapshot?.animations[0]?.keyframes[0]?.properties).toEqual({
      opacity: "0.2",
    });
    const anim = snapshot?.animations[0];
    if (!anim) throw new Error("missing animation");
    const css = reconstructMotionCss(anim);
    expect(css).toContain("@keyframes pulseAnim");
    expect(css).toContain("animation-duration: 1200ms;");
    expect(css).not.toContain("evil.test");
  });

  it("parses named and cubic-bezier timing functions and rejects invalid curves", () => {
    expect(parseCubicBezier("ease-in-out")).toEqual([0.42, 0, 0.58, 1]);
    expect(parseCubicBezier("cubic-bezier(0.2, 0.8, 0.3, 1.2)")).toEqual([
      0.2, 0.8, 0.3, 1.2,
    ]);
    expect(parseCubicBezier("cubic-bezier(-0.5, 0, 0.5, 1)")).toBeNull();
    expect(parseCubicBezier("steps(4, end)")).toBeNull();
  });

  it("rejects unavailable or malformed snapshots", () => {
    expect(parseMotionSnapshot({ unavailable: true })).toBeNull();
    expect(parseMotionSnapshot({ scope: "unknown" })).toBeNull();
  });
});
