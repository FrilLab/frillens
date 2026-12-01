import { createAssetBlob } from "../assets/content";

export const ELEMENT_PROPERTIES = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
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
  "border-right-width",
  "border-right-style",
  "border-right-color",
  "border-bottom-width",
  "border-bottom-style",
  "border-bottom-color",
  "border-left-width",
  "border-left-style",
  "border-left-color",
  "border-radius",
  "box-shadow",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-transform",
  "text-decoration-line",
  "opacity",
  "overflow",
  "flex-direction",
  "flex-wrap",
  "justify-content",
  "align-items",
  "gap",
  "grid-template-columns",
  "grid-template-rows",
  "grid-column",
  "grid-row",
  "place-items",
  "align-content",
  "justify-items",
  "transform",
] as const;

export const INHERITED_PROPERTIES = [
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-transform",
] as const;

const properties = new Set<string>(ELEMENT_PROPERTIES);
const inheritedProperties = new Set<string>(INHERITED_PROPERTIES);

export const ELEMENT_SCAN = String.raw`(() => {
  const element = typeof $0 === "undefined" ? null : $0;
  if (!(element instanceof Element) || element.ownerDocument !== document ||
      element.getRootNode() !== document) return { unavailable: true };
  const props = ${JSON.stringify(ELEMENT_PROPERTIES)};
  const inheritedProps = ${JSON.stringify(INHERITED_PROPERTIES)};
  const safeVal = (v, max = 256) => {
    const t = String(v || "").trim();
    if (!t || t.length > max || /url\s*\(|attr\s*\(|data:|javascript:|\\/i.test(t)) return "";
    return t;
  };
  const project = (style, list = props) => {
    const values = {};
    for (const name of list) {
      const value = safeVal(style.getPropertyValue(name));
      if (value) values[name] = value;
    }
    return values;
  };
  const customProps = {};
  const collectCustomFromStyle = (style) => {
    for (let i = 0; i < style.length && Object.keys(customProps).length < 30; i++) {
      const name = style[i];
      if (!name || !name.startsWith("--") || name.length > 64) continue;
      const val = safeVal(style.getPropertyValue(name), 128);
      if (val) customProps[name] = val;
    }
    const cssText = style.cssText || "";
    const varRefs = cssText.match(/var\(\s*(--[a-zA-Z0-9_-]{1,64})/g);
    if (varRefs) {
      const computed = getComputedStyle(element);
      for (const ref of varRefs) {
        if (Object.keys(customProps).length >= 30) break;
        const name = ref.replace(/^var\(\s*/, "");
        if (!customProps[name]) {
          const val = safeVal(computed.getPropertyValue(name), 128);
          if (val) customProps[name] = val;
        }
      }
    }
  };
  const rules = [];
  let inaccessible = 0;
  let visited = 0;
  const cleanSelector = (sel) =>
    String(sel || "")
      .replace(/\[[^\]]*\]/g, "[attr]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
  // Only active top-level rules and active media/supports groups.
  const visit = (list, depth) => {
    if (depth > 5) return;
    for (const rule of list) {
      if (++visited > 2000 || rules.length >= 30) return;
      if (rule instanceof CSSStyleRule) {
        try {
          if (element.matches(rule.selectorText)) {
            collectCustomFromStyle(rule.style);
            const decls = project(rule.style);
            if (Object.keys(decls).length > 0) {
              rules.push({ selector: cleanSelector(rule.selectorText), declarations: decls });
            }
          }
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
  if (element instanceof HTMLElement || element instanceof SVGElement) {
    collectCustomFromStyle(element.style);
  }
  const rect = element.getBoundingClientRect();
  let svg = "";
  if (element instanceof SVGSVGElement) {
    const code = new XMLSerializer().serializeToString(element);
    if (code.length <= 65536) svg = code;
  }
  const roleAttr = (element.getAttribute("role") || "").trim().toLowerCase();
  const parent = element.parentElement;
  const inherited = parent ? project(getComputedStyle(parent), inheritedProps) : {};
  return {
    tag: element.localName,
    role: /^[a-z]{2,32}$/.test(roleAttr) ? roleAttr : "",
    childCount: element.children.length,
    hasShadowRoot: Boolean(element.shadowRoot),
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    styles: project(getComputedStyle(element)),
    before: project(getComputedStyle(element, "::before")),
    after: project(getComputedStyle(element, "::after")),
    inherited,
    customProperties: customProps,
    rules,
    inaccessible,
    svg,
  };
})()`;

export type StyleMap = Record<string, string>;

export interface MatchedRule {
  selector: string;
  declarations: StyleMap;
}

export interface ElementDetails {
  tag: string;
  role: string;
  childCount: number;
  hasShadowRoot: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  styles: StyleMap;
  before: StyleMap;
  after: StyleMap;
  inherited: StyleMap;
  customProperties: StyleMap;
  rules: MatchedRule[];
  inaccessible: number;
  svg: string;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function isSafeCssValue(raw: unknown, maxLen = 256): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= maxLen &&
    !/url\s*\(|attr\s*\(|data:|javascript:|[\\;{}<>]/i.test(raw)
  );
}

function styleMap(
  value: unknown,
  allowlist: Set<string> = properties,
): StyleMap {
  const input = record(value);
  const result: StyleMap = {};
  for (const name of allowlist) {
    const raw = input[name];
    if (isSafeCssValue(raw)) {
      result[name] = raw;
    }
  }
  return result;
}

function customPropertyMap(value: unknown): StyleMap {
  const input = record(value);
  const result: StyleMap = {};
  let count = 0;
  for (const [key, raw] of Object.entries(input)) {
    if (count >= 30) break;
    if (/^--[a-zA-Z0-9_-]{1,64}$/.test(key) && isSafeCssValue(raw, 128)) {
      result[key] = raw;
      count += 1;
    }
  }
  return result;
}

function parseRules(value: unknown): MatchedRule[] {
  if (!Array.isArray(value)) return [];
  const rules: MatchedRule[] = [];
  for (const raw of value.slice(0, 30)) {
    const obj = record(raw);
    if ("declarations" in obj) {
      const selectorRaw =
        typeof obj.selector === "string"
          ? obj.selector
              .replace(/[\r\n{}<>]/g, " ")
              .trim()
              .slice(0, 120)
          : "";
      const declarations = styleMap(obj.declarations);
      if (Object.keys(declarations).length > 0) {
        rules.push({ selector: selectorRaw || "matched", declarations });
      }
    } else {
      // Backwards-compatible shape where a rule was passed as a flat StyleMap.
      const declarations = styleMap(obj);
      if (Object.keys(declarations).length > 0) {
        rules.push({ selector: "matched", declarations });
      }
    }
  }
  return rules;
}

function coordinate(value: unknown): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= -1_000_000 &&
    value <= 1_000_000
    ? Math.round(value * 100) / 100
    : 0;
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
  const role =
    typeof input.role === "string" && /^[a-z]{2,32}$/.test(input.role)
      ? input.role
      : "";
  const childCount =
    typeof input.childCount === "number" &&
    Number.isSafeInteger(input.childCount) &&
    input.childCount >= 0
      ? Math.min(100_000, input.childCount)
      : 0;

  return {
    tag: input.tag,
    role,
    childCount,
    hasShadowRoot: input.hasShadowRoot === true,
    x: coordinate(input.x),
    y: coordinate(input.y),
    width: dimension(input.width),
    height: dimension(input.height),
    styles: styleMap(input.styles),
    before: styleMap(input.before),
    after: styleMap(input.after),
    inherited: styleMap(input.inherited, inheritedProperties),
    customProperties: customPropertyMap(input.customProperties),
    rules: parseRules(input.rules),
    inaccessible: Math.min(100, Math.trunc(dimension(input.inaccessible))),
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
  const blocks: string[] = [];
  if (Object.keys(details.customProperties).length > 0) {
    blocks.push(block(":root", details.customProperties));
  }
  blocks.push(block(".inspected-element", details.styles));
  if (Object.keys(details.before).length > 0) {
    blocks.push(block(".inspected-element::before", details.before));
  }
  if (Object.keys(details.after).length > 0) {
    blocks.push(block(".inspected-element::after", details.after));
  }
  return blocks.join("\n\n");
}

export function formatMatchedRules(details: ElementDetails): string {
  return details.rules
    .map((rule, index) =>
      [
        `/* Rule ${index + 1}: ${rule.selector} */`,
        ...Object.entries(rule.declarations).map(
          ([key, value]) => `${key}: ${value};`,
        ),
      ].join("\n"),
    )
    .join("\n\n");
}

export function formatInheritedStyles(details: ElementDetails): string {
  return Object.entries(details.inherited)
    .map(([key, value]) => `${key}: ${value};`)
    .join("\n");
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

export function reconstructHtml(details: ElementDetails): string {
  const css = reconstructCss(details);
  if (details.tag === "svg" && details.svg) {
    return `<!-- Synthetic FrilLens reconstruction (validated static SVG + computed CSS) -->\n<style>\n${css}\n</style>\n${details.svg}`;
  }
  const roleAttr = details.role ? ` role="${details.role}"` : "";
  const markup = VOID_TAGS.has(details.tag)
    ? `<${details.tag} class="inspected-element"${roleAttr} />`
    : `<${details.tag} class="inspected-element"${roleAttr}><!-- synthetic placeholder (${details.childCount} children) --></${details.tag}>`;
  return `<!-- Synthetic FrilLens reconstruction (not original source) -->\n<style>\n${css}\n</style>\n${markup}`;
}
