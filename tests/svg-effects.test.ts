import { describe, expect, it } from "vitest";
import {
  safeEffectProperty,
  safeFilterAttribute,
} from "../lib/assets/svg-effects";

describe("bounded local SVG effects", () => {
  it("accepts design-tool shadow primitives", () => {
    expect(
      safeFilterAttribute("filter", "width", "141.825", "userSpaceOnUse"),
    ).toBe(true);
    expect(
      safeFilterAttribute(
        "feGaussianBlur",
        "stdDeviation",
        "5.90937",
        "userSpaceOnUse",
      ),
    ).toBe(true);
    expect(
      safeFilterAttribute(
        "feComposite",
        "operator",
        "arithmetic",
        "userSpaceOnUse",
      ),
    ).toBe(true);
    expect(
      safeFilterAttribute("feComposite", "k2", "-1", "userSpaceOnUse"),
    ).toBe(true);
    expect(safeEffectProperty("mix-blend-mode", "multiply")).toBe(true);
  });

  it("rejects external references, event attributes and excessive filter values", () => {
    expect(
      safeEffectProperty("filter", "url(https://example.test/f.svg#shadow)"),
    ).toBe(false);
    expect(
      safeFilterAttribute("filter", "href", "#external", "userSpaceOnUse"),
    ).toBe(false);
    expect(
      safeFilterAttribute("feBlend", "onload", "alert(1)", "userSpaceOnUse"),
    ).toBe(false);
    expect(
      safeFilterAttribute(
        "feGaussianBlur",
        "stdDeviation",
        "999999",
        "userSpaceOnUse",
      ),
    ).toBe(false);
    expect(
      safeFilterAttribute("filter", "width", "999999", "userSpaceOnUse"),
    ).toBe(false);
  });
});
