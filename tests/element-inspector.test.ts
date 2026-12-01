import { describe, expect, it } from "vitest";
import { parseElementDetails, reconstructCss } from "../lib/elements/inspect";

describe("element inspection projection", () => {
  it("returns only allowlisted CSS and safe dimensions", () => {
    const result = parseElementDetails({
      tag: "button",
      width: 123.456,
      height: 40,
      styles: {
        color: "rgb(1, 2, 3)",
        "background-image": "url(https://example.test/private)",
        content: "private input",
        display: "flex",
      },
      before: { color: "red; }" },
      rules: [{ opacity: "0.5" }],
    });
    expect(result).toMatchObject({
      tag: "button",
      width: 123.46,
      styles: { color: "rgb(1, 2, 3)", display: "flex" },
      before: {},
      rules: [{ opacity: "0.5" }],
    });
    if (!result) throw new Error("missing details");
    expect(reconstructCss(result)).toContain(".inspected-element");
    expect(reconstructCss(result)).not.toContain("private");
  });

  it("rejects invalid selection", () => {
    expect(parseElementDetails({ unavailable: true })).toBeNull();
    expect(parseElementDetails({ tag: "<script>" })).toBeNull();
  });
});
