import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAssetBlob,
  decodeAssetBytes,
  matchesRasterSignature,
  safeSvgStyle,
  validateStaticSvg,
} from "../lib/assets/content";

describe("asset response validation", () => {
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

  it("recognizes supported raster signatures", () => {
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
  });

  it("accepts common static presentation styles and rejects external CSS", () => {
    expect(safeSvgStyle("fill:#fff;stroke-width:2;opacity:0.5")).toBe(true);
    expect(safeSvgStyle("fill:url(#gradient)")).toBe(true);
    expect(safeSvgStyle("fill:url(https://example.test/a.svg)")).toBe(false);
    expect(safeSvgStyle("background:red")).toBe(false);
    expect(safeSvgStyle("fill:var(--private)")).toBe(false);
    expect(safeSvgStyle("mask-type:luminance;mix-blend-mode:multiply")).toBe(
      true,
    );
    expect(safeSvgStyle("filter:url(#shadow)")).toBe(true);
    expect(safeSvgStyle("filter:url(https://example.test/a.svg#shadow)")).toBe(
      false,
    );
  });

  it("rejects DTD, processing instructions, oversized, and malicious SVG markup", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(
      validateStaticSvg(
        enc('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>'),
      ),
    ).toBe(false);
    expect(
      validateStaticSvg(
        enc(
          '<?xml version="1.0"?><?evil?><svg xmlns="http://www.w3.org/2000/svg"/>',
        ),
      ),
    ).toBe(false);
    expect(validateStaticSvg(new Uint8Array(512 * 1024 + 1))).toBe(false);

    vi.stubGlobal(
      "DOMParser",
      class {
        parseFromString(xml: string) {
          const svgNs = "http://www.w3.org/2000/svg";
          const root = {
            localName: "svg",
            namespaceURI: svgNs,
            attributes: [{ name: "xmlns", localName: "xmlns", value: svgNs }],
          };
          const child = xml.includes("foreignObject")
            ? {
                localName: "foreignObject",
                namespaceURI: svgNs,
                attributes: [],
              }
            : xml.includes("javascript:")
              ? {
                  localName: "use",
                  namespaceURI: svgNs,
                  attributes: [
                    { name: "href", localName: "href", value: "javascript:1" },
                  ],
                }
              : xml.includes("https://")
                ? {
                    localName: "rect",
                    namespaceURI: svgNs,
                    attributes: [
                      {
                        name: "fill",
                        localName: "fill",
                        value: "url(https://evil.test/#a)",
                      },
                    ],
                  }
                : {
                    localName: "rect",
                    namespaceURI: svgNs,
                    attributes: [
                      { name: "fill", localName: "fill", value: "#1186ce" },
                    ],
                  };
          return {
            documentElement: root,
            getElementsByTagName: () => [root, child],
          };
        }
      },
    );

    expect(
      validateStaticSvg(
        enc(
          '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#1186ce"/></svg>',
        ),
      ),
    ).toBe(true);
    expect(
      validateStaticSvg(
        enc('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>'),
      ),
    ).toBe(false);
    expect(
      validateStaticSvg(
        enc(
          '<svg xmlns="http://www.w3.org/2000/svg"><use href="javascript:1"/></svg>',
        ),
      ),
    ).toBe(false);
    expect(
      validateStaticSvg(
        enc(
          '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.test/#a)"/></svg>',
        ),
      ),
    ).toBe(false);
  });
});
