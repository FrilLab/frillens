import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSvgPipeline } from "../lib/assets/content";
import { editedSvgFilename, prepareEditedSvg } from "../lib/assets/svg/edit";
import { parseSvgXml } from "../lib/assets/svg/parse";
import {
  evaluateSvgExportPolicy,
  sanitizeSvgMarkup,
} from "../lib/assets/svg/security";
import { SVG_BUDGETS } from "../lib/assets/svg/types";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("SVG export security policy & compatibility (real XML DOM + DOMPurify + css-tree)", () => {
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

  it("parses XML into a detached document without invoking DOMParser", () => {
    const browserParser = vi.fn(() => {
      throw new Error("unexpected browser markup parser");
    });
    vi.stubGlobal("DOMParser", browserParser);
    const source =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
      "<!-- <!DOCTYPE svg> --><title>A &amp; B &#x3C;</title>" +
      '<style><![CDATA[.x { fill: red; }]]></style><use xlink:href="#x"/>' +
      '<rect id="x" width="12" height="12"/></svg>';
    const parsed = parseSvgXml(source);
    expect(browserParser).not.toHaveBeenCalled();
    expect(parsed.document.defaultView).toBeNull();
    expect(parsed.root.querySelector("title")?.textContent).toBe("A & B <");
    expect(parsed.root.querySelector("style")?.textContent).toBe(
      ".x { fill: red; }",
    );
    expect(
      parsed.root
        .querySelector("use")
        ?.getAttributeNS("http://www.w3.org/1999/xlink", "href"),
    ).toBe("#x");
    expect(evaluateSvgExportPolicy(source).svgText).toBe(source);
  });

  it("rejects entity declarations, unknown entities, unsafe PIs and incompatible declarations before sanitization", () => {
    const root = '<svg xmlns="http://www.w3.org/2000/svg">';
    for (const source of [
      `<!DOCTYPE svg [<!ENTITY a "text">]>${root}<text>&a;</text></svg>`,
      `${root}<text>&unknown;</text></svg>`,
      `${root}<?xml-stylesheet href="https://example.test/a.css"?></svg>`,
      `<?xml version="1.0" encoding="UTF-16"?>${root}</svg>`,
      `<?xml version="1.1"?>${root}</svg>`,
      `${root}<rect></svg>`,
    ]) {
      expect(() => parseSvgXml(source)).toThrow();
      expect(() => sanitizeSvgMarkup(source)).toThrow();
      expect(evaluateSvgExportPolicy(source).allowed).toBe(false);
    }
  });

  it("retains unsafe nodes as inspection data but never exports them as original", () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="12" height="12" onload="alert(1)"/><script>alert(1)</script></svg>';
    const parsed = parseSvgXml(source);
    expect(parsed.stats.hasScripts).toBe(true);
    expect(parsed.stats.hasEventHandlers).toBe(true);
    const decision = evaluateSvgExportPolicy(source);
    expect(decision.mode).toBe("sanitized");
    expect(decision.svgText).not.toMatch(/<script|onload=/i);
  });

  it("exports the exact safe edited SVG independently of the original", async () => {
    const original =
      '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12"/><circle cx="6" cy="6" r="3"/></svg>';
    const source = original.replace('<rect width="12" height="12"/>', "");
    const draft = prepareEditedSvg(source);
    expect(await draft.blob.text()).toBe(source);
    expect(await draft.previewBlob.text()).toBe(source);
    expect(draft.blob.type).toBe("image/svg+xml");
    expect(original).toContain("<rect");
    expect(editedSvgFilename("icon.svg")).toBe("icon-edited.svg");
  });

  it("rejects edited SVG that needs sanitization or fails validation", () => {
    const root = '<svg xmlns="http://www.w3.org/2000/svg">';
    const rect = '<rect width="12" height="12"/>';
    for (const source of [
      root,
      `${root}${rect}<script>alert(1)</script></svg>`,
      `${root}${rect}<image href="https://evil.test/a.png"/></svg>`,
      `${root}<rect width="12" height="12" onclick="alert(1)"/></svg>`,
      '<svg xmlns="http://www.w3.org/2000/svg" width="20000" height="20000"/>',
    ]) {
      expect(() => prepareEditedSvg(source)).toThrow();
    }
  });

  it("preserves ordinary SVG graphical features cleanly without allowlist rejections", () => {
    const richSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100" aria-labelledby="t" data-figma="layer1">
      <title id="t">Rich SVG</title>
      <style><![CDATA[.ring { stroke: currentColor; fill: none; }]]></style>
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z"/></marker>
        <pattern id="pat" width="10" height="10" patternUnits="userSpaceOnUse"><circle cx="5" cy="5" r="2" fill="#1186ce"/></pattern>
        <linearGradient id="lg"><stop offset="0" stop-color="#f9c685"/><stop offset="1" stop-color="#db963b"/></linearGradient>
        <filter id="flt">
          <feTurbulence type="fractalNoise" baseFrequency="0.05" numOctaves="2" result="n"/>
          <feDisplacementMap in="SourceGraphic" in2="n" scale="3" xChannelSelector="R" yChannelSelector="G"/>
          <feMorphology operator="erode" radius="1"/>
          <feDropShadow dx="1" dy="1" stdDeviation="2" flood-color="#000" flood-opacity="0.25"/>
        </filter>
        <symbol id="sym" viewBox="0 0 20 20"><rect width="20" height="20" fill="url(#lg)"/></symbol>
      </defs>
      <g style="mix-blend-mode:multiply;isolation:isolate" filter="url(#flt)">
        <use xlink:href="#sym" x="10" y="10" width="20" height="20"/>
        <path class="ring" d="M10 80 L90 80" marker-end="url(#arrow)"/>
        <rect x="40" y="10" width="40" height="40" fill="url(#pat)"/>
        <image href="data:image/png;base64,${PNG_1X1}" x="10" y="40" width="16" height="16"/>
        <text x="10" y="95" font-size="10">Vector</text>
      </g>
    </svg>`;

    const result = createSvgPipeline(richSvg, "");
    expect(result.status).toBe("ready");
    expect(result.exportDecision.mode).toBe("original");
    expect(result.exportDecision.svgText).toBe(richSvg);
  });

  it("blocks scripts, event handlers, javascript URLs, xml:base, and unsafe animations", () => {
    const cases: Array<[string, string]> = [
      [
        "script element",
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/><script>alert(1)</script></svg>',
      ],
      [
        "event handler",
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" onclick="alert(1)"/></svg>',
      ],
      [
        "javascript href on anchor",
        '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
      ],
      [
        "xml:base redirect",
        '<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.test/"><rect width="10" height="10"/></svg>',
      ],
      [
        "animate targeting href",
        '<svg xmlns="http://www.w3.org/2000/svg"><use href="#x"><animate attributeName="href" values="javascript:alert(1)" dur="1s"/></use><rect width="10" height="10"/></svg>',
      ],
      [
        "animate event begin",
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"><animate attributeName="opacity" begin="click" values="1;0" dur="1s"/></rect></svg>',
      ],
    ];

    for (const [label, svg] of cases) {
      const decision = evaluateSvgExportPolicy(svg);
      expect(decision.mode, label).not.toBe("original");
      if (decision.svgText) {
        expect(decision.svgText, label).not.toMatch(
          /<script|onclick|javascript:|xml:base|attributeName="href"|begin="click"/i,
        );
      }
    }
  });

  it("blocks external resource requests in image, feImage, use, and CSS", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
      <style>@import url("https://evil.test/s.css"); .a { fill: url("https://evil.test/p.svg#g"); }</style>
      <defs><filter id="f"><feImage xlink:href="https://evil.test/fe.png"/></filter></defs>
      <rect class="a" width="20" height="20" filter="url(#f)"/>
      <use href="https://evil.test/sprite.svg#icon"/>
      <image href="https://evil.test/track.png" width="10" height="10"/>
    </svg>`;
    const decision = evaluateSvgExportPolicy(svg);
    expect(decision.mode).toBe("sanitized");
    expect(decision.svgText).not.toContain("evil.test");
    expect(decision.svgText).not.toContain("@import");
  });

  it("rejects DTD/XXE, unsafe processing instructions, cyclic references, and oversized budgets", () => {
    expect(
      evaluateSvgExportPolicy(
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
      ).allowed,
    ).toBe(false);

    expect(
      evaluateSvgExportPolicy(
        '<?xml-stylesheet type="text/xsl" href="https://evil.test/a.xsl"?><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      ).allowed,
    ).toBe(false);

    expect(
      evaluateSvgExportPolicy(
        '<svg xmlns="http://www.w3.org/2000/svg"><defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs><use href="#a"/></svg>',
      ).allowed,
    ).toBe(false);

    const tooManyElements = `<svg xmlns="http://www.w3.org/2000/svg">${"<g/>".repeat(SVG_BUDGETS.maxElements + 1)}</svg>`;
    expect(evaluateSvgExportPolicy(tooManyElements).allowed).toBe(false);
  });
});
