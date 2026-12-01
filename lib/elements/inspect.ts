import { createAssetBlob } from "../assets/content";

export const ELEMENT_PROPERTIES = [
  "display",
  "position",
  "box-sizing",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "color",
  "background-color",
  "background-image",
  "background-size",
  "background-position",
  "border-top-width",
  "border-top-style",
  "border-top-color",
  "border-radius",
  "box-shadow",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-align",
  "opacity",
  "overflow",
  "flex-direction",
  "flex-wrap",
  "justify-content",
  "align-items",
  "gap",
  "grid-template-columns",
  "grid-template-rows",
  "transform",
] as const;

const properties = new Set<string>(ELEMENT_PROPERTIES);

export const ELEMENT_SCAN = String.raw`(() => {
  const element = typeof $0 === "undefined" ? null : $0;
  if (!(element instanceof Element) || element.ownerDocument !== document ||
      element.getRootNode() !== document) return { unavailable: true };
  const props = ${JSON.stringify(ELEMENT_PROPERTIES)};
  const project = (style) => {
    const values = {};
    for (const name of props) {
      const value = style.getPropertyValue(name).trim();
      if (value && value.length <= 256 &&
          !/url\s*\(|attr\s*\(|data:|javascript:|\\/i.test(value)) values[name] = value;
    }
    return values;
  };
  const rules = [];
  let inaccessible = 0;
  let visited = 0;
  // Only active top-level rules and active media/supports groups.
  const visit = (list, depth) => {
    if (depth > 5) return;
    for (const rule of list) {
      if (++visited > 2000 || rules.length >= 30) return;
      if (rule instanceof CSSStyleRule) {
        try {
          if (element.matches(rule.selectorText)) rules.push(project(rule.style));
        } catch {}
      } else if (rule instanceof CSSMediaRule && matchMedia(rule.conditionText).matches) {
        visit(rule.cssRules, depth + 1);
      } else if (rule instanceof CSSSupportsRule && CSS.supports(rule.conditionText)) {
        visit(rule.cssRules, depth + 1);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets).slice(0, 100)) {
    if (visited > 2000 || rules.length >= 30) break;
    try {
      if (!sheet.disabled && (!sheet.media.mediaText || matchMedia(sheet.media.mediaText).matches)) {
        visit(sheet.cssRules, 0);
      }
    } catch { inaccessible += 1; }
  }
  const rect = element.getBoundingClientRect();
  let svg = "";
  if (element instanceof SVGSVGElement) {
    const code = new XMLSerializer().serializeToString(element);
    if (code.length <= 65536) svg = code;
  }
  return {
    tag: element.localName,
    width: rect.width,
    height: rect.height,
    styles: project(getComputedStyle(element)),
    before: project(getComputedStyle(element, "::before")),
    after: project(getComputedStyle(element, "::after")),
    rules,
    inaccessible,
    svg,
  };
})()`;

type StyleMap = Record<string, string>;

export interface ElementDetails {
  tag: string;
  width: number;
  height: number;
  styles: StyleMap;
  before: StyleMap;
  after: StyleMap;
  rules: StyleMap[];
  inaccessible: number;
  svg: string;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function styleMap(value: unknown): StyleMap {
  const input = record(value);
  const result: StyleMap = {};
  for (const name of properties) {
    const raw = input[name];
    if (
      typeof raw === "string" &&
      raw.length > 0 &&
      raw.length <= 256 &&
      !/url\s*\(|attr\s*\(|data:|javascript:|[\\;{}<>]/i.test(raw)
    ) {
      result[name] = raw;
    }
  }
  return result;
}

function dimension(value: unknown): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1_000_000
    ? Math.round(value * 100) / 100
    : 0;
}

export function parseElementDetails(value: unknown): ElementDetails | null {
  const input = record(value);
  if (
    typeof input.tag !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(input.tag)
  ) {
    return null;
  }
  let svg = "";
  if (typeof input.svg === "string" && input.svg.length <= 65536) {
    try {
      if (new TextEncoder().encode(input.svg).length <= 65536) {
        createAssetBlob(input.svg, "", "svg");
        svg = input.svg;
      }
    } catch {
      // Unsupported or active SVG is not exported.
    }
  }
  return {
    tag: input.tag,
    width: dimension(input.width),
    height: dimension(input.height),
    styles: styleMap(input.styles),
    before: styleMap(input.before),
    after: styleMap(input.after),
    rules: Array.isArray(input.rules)
      ? input.rules.slice(0, 30).map(styleMap)
      : [],
    inaccessible: Math.min(100, dimension(input.inaccessible)),
    svg,
  };
}

export function reconstructCss(details: ElementDetails): string {
  function block(selector: string, styles: StyleMap) {
    return [
      `${selector} {`,
      ...Object.entries(styles).map(([key, value]) => `  ${key}: ${value};`),
      "}",
    ].join("\n");
  }
  return [
    block(".inspected-element", details.styles),
    block(".inspected-element::before", details.before),
    block(".inspected-element::after", details.after),
  ].join("\n\n");
}

export function formatMatchedRules(details: ElementDetails): string {
  return details.rules
    .map((rule, index) =>
      [
        `/* Rule ${index + 1} */`,
        ...Object.entries(rule).map(([key, value]) => `${key}: ${value};`),
      ].join("\n"),
    )
    .join("\n\n");
}
