import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertExportable, prepareAssetExport } from "../lib/assets/export";
import { inspectSvgSprite } from "../lib/assets/svg/resolver";
import { evaluateSvgExportPolicy } from "../lib/assets/svg/security";
import type { Asset } from "../types/asset";

const svg = (children: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg">${children}</svg>`;

describe("SVG sprite preview and original export", () => {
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

  it("renders a large sprite as one preview and samples its thumbnail", () => {
    const source = svg(
      Array.from(
        { length: 1113 },
        (_, i) =>
          `<symbol id="icon-${i}" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></symbol>`,
      ).join(""),
    );
    const sprite = inspectSvgSprite(source);
    expect(sprite?.count).toBe(1113);
    const grid = sprite?.preview();
    expect(grid?.count).toBe(1113);
    expect(grid?.source).toContain('href="#icon-1112"');
    expect(evaluateSvgExportPolicy(grid?.source ?? "").mode).toBe("original");
    const thumb = sprite?.preview(12, 6);
    expect(thumb?.count).toBe(12);
    expect(thumb?.source).not.toContain('id="icon-1112"');
  });

  it("preserves shared definitions in the preview only", () => {
    const source = svg(
      '<defs><linearGradient id="paint"><stop stop-color="red"/></linearGradient></defs><symbol id="square" viewBox="0 0 16 24"><path fill="url(#paint)" d="M0 0h16v24z"/></symbol>',
    );
    const grid = inspectSvgSprite(source)?.preview();
    expect(grid?.source).toContain('id="paint"');
    expect(grid?.source).toContain('viewBox="0 0 16 24"');
    expect(grid?.source).toContain('href="#square"');
    expect(evaluateSvgExportPolicy(grid?.source ?? "").mode).toBe("original");
  });

  it("downloads the original file, not the rendered grid", async () => {
    const source = svg(
      '<symbol id="icon" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></symbol>',
    );
    const blob = new Blob([source], { type: "image/svg+xml" });
    const asset: Asset = {
      id: 1,
      name: "icons.svg",
      format: "svg",
      category: "vector",
      size: blob.size,
      sources: ["network"],
    };
    await assertExportable(blob);
    const result = await prepareAssetExport(asset, async () => blob);
    expect(result.filename).toBe("icons.svg");
    expect(await result.blob.text()).toBe(source);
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

  it("does not preview missing local dependencies", () => {
    const sprite = inspectSvgSprite(
      svg(
        '<symbol id="icon" viewBox="0 0 16 16"><use href="#missing"/></symbol>',
      ),
    );
    expect(sprite?.preview()).toBeNull();
  });
});
