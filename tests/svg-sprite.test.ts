import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectSvgSprite } from "../lib/assets/svg/resolver";
import { evaluateSvgExportPolicy } from "../lib/assets/svg/security";

const svg = (children: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg">${children}</svg>`;

describe("network SVG sprite explorer", () => {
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

  it("indexes large symbol-only libraries without the inline result cap", () => {
    const source = svg(
      Array.from(
        { length: 1113 },
        (_, i) =>
          `<symbol id="icon-${i}" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></symbol>`,
      ).join(""),
    );
    const sprite = inspectSvgSprite(source);
    expect(sprite?.symbols).toHaveLength(1113);
    const output = sprite?.extract("icon-1112") ?? "";
    expect(output).toContain('href="#icon-1112"');
    expect(output).not.toContain('id="icon-0"');
    expect(evaluateSvgExportPolicy(output).mode).toBe("original");
  });

  it("preserves dimensions and resolves shared definitions", () => {
    const sprite = inspectSvgSprite(
      svg(
        '<defs><linearGradient id="paint"><stop stop-color="red"/></linearGradient></defs><symbol id="square" viewBox="0 0 16 24"><path fill="url(#paint)" d="M0 0h16v24z"/></symbol>',
      ),
    );
    expect(sprite?.symbols).toEqual([
      { id: "square", viewBox: "0 0 16 24", width: 16, height: 24 },
    ]);
    const output = sprite?.extract("square") ?? "";
    expect(output).toContain('id="paint"');
    expect(output).toContain('width="16"');
    expect(evaluateSvgExportPolicy(output).mode).toBe("original");
  });

  it("does not treat ordinary SVGs as definition-only sprites", () => {
    expect(
      inspectSvgSprite(
        svg(
          '<symbol id="icon" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></symbol><use href="#icon"/>',
        ),
      ),
    ).toBeNull();
  });

  it("rejects unsafe documents and duplicate symbol identifiers", () => {
    const symbol =
      '<symbol id="icon" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></symbol>';
    expect(
      inspectSvgSprite(svg(`<script>alert(1)</script>${symbol}`)),
    ).toBeNull();
    expect(inspectSvgSprite(svg(symbol + symbol))).toBeNull();
  });

  it("does not export a symbol with a missing local dependency", () => {
    const sprite = inspectSvgSprite(
      svg(
        '<symbol id="icon" viewBox="0 0 16 16"><use href="#missing"/></symbol>',
      ),
    );
    expect(sprite?.extract("icon")).toBeNull();
  });
});
