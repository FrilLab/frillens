import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAssetBlob,
  createSvgPipeline,
  decodeAssetBytes,
  matchesRasterSignature,
  sniffImageFormat,
} from "../lib/assets/content";
import { evaluateSvgExportPolicy } from "../lib/assets/svg/security";
import { sanitizeSvgInlineStyle } from "../lib/assets/svg/styles";

describe("asset response validation", () => {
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

  it("preserves GIF bytes in a typed blob", async () => {
    const original = Uint8Array.from([71, 73, 70, 56, 57, 97, 0, 1]);
    const blob = createAssetBlob(
      btoa(String.fromCharCode(...original)),
      "base64",
      "gif",
    );
    expect(blob.type).toBe("image/gif");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(original);
  });

  it("rejects a mismatched signature", () => {
    expect(() => createAssetBlob(btoa("<html>"), "base64", "png")).toThrow();
  });

  it("rejects non-base64 raster content", () => {
    expect(() => decodeAssetBytes("GIF89a", "", "gif")).toThrow();
  });

  it("recognizes supported raster signatures and SVG sniffing", () => {
    expect(
      matchesRasterSignature(
        Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
        "png",
      ),
    ).toBe(true);
    expect(
      matchesRasterSignature(Uint8Array.from([255, 216, 255]), "jpeg"),
    ).toBe(true);
    expect(
      matchesRasterSignature(new TextEncoder().encode("RIFF0000WEBP"), "webp"),
    ).toBe(true);
    expect(
      matchesRasterSignature(new TextEncoder().encode("GIF87a"), "gif"),
    ).toBe(true);
    expect(
      sniffImageFormat(
        new TextEncoder().encode(
          '\uFEFF<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>',
        ),
      ),
    ).toBe("svg");
  });

  it("validates inline CSS via css-tree and rejects external or escaped CSS URLs", () => {
    expect(
      sanitizeSvgInlineStyle("fill:#fff;stroke-width:2;opacity:0.5").safe,
    ).toBe(true);
    expect(sanitizeSvgInlineStyle("fill:url(#gradient)").safe).toBe(true);
    expect(
      sanitizeSvgInlineStyle("fill:url(https://example.test/a.svg)").safe,
    ).toBe(false);
    expect(sanitizeSvgInlineStyle("fill:var(--accent, #1186ce)").safe).toBe(
      true,
    );
    expect(
      sanitizeSvgInlineStyle("mask-type:luminance;mix-blend-mode:multiply")
        .safe,
    ).toBe(true);
    expect(sanitizeSvgInlineStyle("filter:url(#shadow)").safe).toBe(true);
    expect(
      sanitizeSvgInlineStyle("filter:url(https://example.test/a.svg#shadow)")
        .safe,
    ).toBe(false);
    expect(
      sanitizeSvgInlineStyle("stroke:\\75\\72\\6c('https://evil.test/x')").safe,
    ).toBe(false);
  });

  it("handles BOM and XML prolog while rejecting DTD, processing instructions, and unsafe markup", () => {
    expect(
      createSvgPipeline(
        '\uFEFF<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" aria-labelledby="t"><title id="t">Ok</title><rect fill="#1186ce" width="10" height="10"/></svg>',
        "",
      ).status,
    ).toBe("ready");

    expect(() =>
      createSvgPipeline(
        '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>',
        "",
      ),
    ).toThrow();
    expect(() =>
      createSvgPipeline(
        '<?xml version="1.0"?><?evil?><svg xmlns="http://www.w3.org/2000/svg"/>',
        "",
      ),
    ).toThrow();
    expect(
      evaluateSvgExportPolicy(
        '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"/></svg>',
      ).allowed,
    ).toBe(false);
    expect(
      evaluateSvgExportPolicy(
        '<svg xmlns="http://www.w3.org/2000/svg"><use href="javascript:1"/></svg>',
      ).mode,
    ).toBe("restricted");
    expect(
      evaluateSvgExportPolicy(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.test/#a)" width="10" height="10"/></svg>',
      ).mode,
    ).toBe("sanitized");
  });
});
