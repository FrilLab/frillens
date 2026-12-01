import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSvgPipeline } from "../lib/assets/content";
import { evaluateSvgExportPolicy } from "../lib/assets/svg/security";
import { safeEffectProperty } from "../lib/assets/svg/styles";

describe("SVG filter, mask, blend, and complex design compatibility", () => {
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

  it("preserves original design SVG with filters, masks, gradients, multiply blend, and arbitrary harmless attributes", () => {
    const designSvg = `<svg width="142" height="142" viewBox="0 0 142 142" fill="none" xmlns="http://www.w3.org/2000/svg" data-figma="gold" aria-labelledby="gtitle">
<title id="gtitle">Gold Badge</title>
<g filter="url(#design-shadow)"><circle cx="71" cy="65" r="59" fill="url(#design-gold)"/></g>
<mask id="design-mask" style="mask-type:luminance" maskUnits="userSpaceOnUse" x="12" y="6" width="119" height="119"><circle cx="71" cy="65" r="59" fill="white"/></mask>
<g mask="url(#design-mask)" style="mix-blend-mode:multiply" opacity=".2"><rect x="82" y="78" width="29" height="103" rx="14" transform="rotate(45 82 78)" stroke="#EBB570" stroke-width="5.9"/></g>
<defs><filter id="design-shadow" x="0" y="0" width="142" height="142" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
<feFlood flood-opacity="0" result="BackgroundImageFix"/>
<feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha"/>
<feOffset dy="5.90937"/><feGaussianBlur stdDeviation="5.90937"/>
<feComposite in2="hardAlpha" operator="arithmetic" k2="-1" k3="1"/>
<feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape"/>
</filter><linearGradient id="design-gold" x1="12" y1="6" x2="12" y2="124" gradientUnits="userSpaceOnUse"><stop stop-color="#F9C685"/><stop offset="1" stop-color="#DB963B"/></linearGradient></defs></svg>`;

    const result = createSvgPipeline(designSvg, "");
    expect(result.status).toBe("ready");
    expect(result.exportDecision.mode).toBe("original");
    expect(result.exportDecision.svgText).toBe(designSvg);
    expect(result.previewSource).toBe(designSvg);
  });

  it("supports 135+ element SVGs with 7 filters, 50+ primitives, turbulence, displacement, and blend modes", () => {
    const filters = Array.from({ length: 7 }, (_, f) => {
      return `<filter id="f-${f}" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">
        <feFlood flood-color="#1186ce" flood-opacity="0.15" result="bg${f}"/>
        <feTurbulence type="fractalNoise" baseFrequency="0.03" numOctaves="2" result="t${f}"/>
        <feDisplacementMap in="SourceGraphic" in2="t${f}" scale="4" xChannelSelector="R" yChannelSelector="G" result="d${f}"/>
        <feOffset dx="1" dy="2" in="d${f}" result="o${f}"/>
        <feGaussianBlur stdDeviation="2.5" in="o${f}" result="b${f}"/>
        <feColorMatrix in="b${f}" type="saturate" values="1.2" result="cm${f}"/>
        <feComposite in="cm${f}" in2="SourceAlpha" operator="arithmetic" k2="-1" k3="1" result="c${f}"/>
        <feBlend mode="multiply" in="SourceGraphic" in2="c${f}"/>
      </filter>`;
    }).join("");
    const shapes = Array.from({ length: 55 }, (_, i) => {
      return `<circle cx="${i * 2}" cy="${i * 2}" r="5" fill="url(#g)" filter="url(#f-${i % 7})" style="mix-blend-mode:multiply"/>`;
    }).join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><defs>${filters}<linearGradient id="g"><stop stop-color="#f9c685"/></linearGradient><mask id="m"><rect width="128" height="128" fill="white"/></mask></defs><g mask="url(#m)">${shapes}</g></svg>`;

    const pipeline = createSvgPipeline(svg, "");
    expect(pipeline.status).toBe("ready");
    expect(pipeline.exportDecision.mode).toBe("original");
  });

  it("blocks external filter/feImage references and event attributes", () => {
    expect(
      safeEffectProperty("filter", "url(https://example.test/f.svg#shadow)"),
    ).toBe(false);
    expect(safeEffectProperty("mix-blend-mode", "multiply")).toBe(true);

    const decision = evaluateSvgExportPolicy(
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><filter id="f"><feImage href="https://evil.test/leak.png"/></filter></defs><rect width="20" height="20" filter="url(#f)" onload="alert(1)"/></svg>',
    );
    expect(decision.mode).toBe("sanitized");
    expect(decision.strippedFeatures).toContain("unsafe_image_reference");
    expect(decision.strippedFeatures).toContain("event_handler_attribute");
    expect(decision.svgText).not.toContain("https://evil.test");
    expect(decision.svgText).not.toContain("onload");
  });
});
