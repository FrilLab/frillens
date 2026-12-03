import { createSvgPipeline } from "../assets/content";
import type { SvgStatus } from "../assets/svg/types";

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
  "aspect-ratio",
  "object-fit",
  "object-position",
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
  "outline-width",
  "outline-style",
  "outline-color",
  "outline-offset",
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
  "visibility",
  "overflow",
  "mix-blend-mode",
  "filter",
  "backdrop-filter",
  "clip-path",
  "mask-mode",
  "mask-repeat",
  "mask-position",
  "mask-size",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "justify-content",
  "align-items",
  "align-self",
  "justify-self",
  "order",
  "gap",
  "grid-template-columns",
  "grid-template-rows",
  "grid-column",
  "grid-row",
  "place-items",
  "align-content",
  "justify-items",
  "transform",
  "transform-origin",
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
  const project = (style, list = props, collectImportant = false) => {
    const values = {};
    const important = [];
    for (const name of list) {
      const value = safeVal(style.getPropertyValue(name));
      if (value) {
        values[name] = value;
        if (collectImportant && style.getPropertyPriority(name) === "important") {
          important.push(name);
        }
      }
    }
    return collectImportant ? { values, important } : values;
  };
  const projectPseudo = (pseudo) => {
    const cs = getComputedStyle(element, pseudo);
    const values = project(cs);
    const content = String(cs.getPropertyValue("content") || "").trim();
    if (content && content !== "none" && content !== "normal") {
      // Synthetic placeholder content only; never copy page text or URLs.
      values.content = '""';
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
  const cleanCtx = (ctx) =>
    String(ctx || "").replace(/[\r\n{}<>]/g, " ").trim().slice(0, 100);

  const visit = (list, depth, contextStack) => {
    if (depth > 6) return;
    for (const rule of list) {
      if (++visited > 2000 || rules.length >= 40) return;
      if (rule instanceof CSSStyleRule) {
        try {
          if (element.matches(rule.selectorText)) {
            collectCustomFromStyle(rule.style);
            const { values: decls, important } = project(rule.style, props, true);
            if (Object.keys(decls).length > 0) {
              const ctx = contextStack.filter(Boolean).join(" / ");
              rules.push({
                selector: cleanSelector(rule.selectorText),
                declarations: decls,
                ...(important.length > 0 ? { important } : {}),
                ...(ctx ? { context: ctx } : {}),
              });
            }
          }
        } catch {}
        if (rule.cssRules && rule.cssRules.length > 0) {
          visit(rule.cssRules, depth + 1, [...contextStack, cleanCtx(rule.selectorText)]);
        }
      } else if (typeof CSSImportRule !== "undefined" && rule instanceof CSSImportRule) {
        try {
          if (rule.styleSheet && rule.styleSheet.cssRules) {
            visit(rule.styleSheet.cssRules, depth + 1, [...contextStack, "@import"]);
          }
        } catch {
          inaccessible += 1;
        }
      } else if (rule instanceof CSSMediaRule) {
        if (matchMedia(rule.conditionText).matches) {
          visit(rule.cssRules, depth + 1, [...contextStack, cleanCtx("@media " + rule.conditionText)]);
        }
      } else if (rule instanceof CSSSupportsRule) {
        if (CSS.supports(rule.conditionText)) {
          visit(rule.cssRules, depth + 1, [...contextStack, cleanCtx("@supports " + rule.conditionText)]);
        }
      } else if (typeof CSSLayerBlockRule !== "undefined" && rule instanceof CSSLayerBlockRule) {
        const layerLabel = rule.name ? "@layer " + rule.name : "@layer";
        visit(rule.cssRules, depth + 1, [...contextStack, cleanCtx(layerLabel)]);
      } else if (typeof CSSContainerRule !== "undefined" && rule instanceof CSSContainerRule) {
        visit(rule.cssRules, depth + 1, [...contextStack, cleanCtx("@container " + (rule.conditionText || ""))]);
      } else if ("cssRules" in rule && rule.cssRules) {
        try {
          visit(rule.cssRules, depth + 1, contextStack);
        } catch {}
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets).slice(0, 100)) {
    if (visited > 2000 || rules.length >= 40) break;
    try {
      if (!sheet.disabled && (!sheet.media.mediaText || matchMedia(sheet.media.mediaText).matches)) {
        visit(sheet.cssRules, 0, []);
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
    before: projectPseudo("::before"),
    after: projectPseudo("::after"),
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
  important?: string[];
  context?: string;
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
  svgStatus?: SvgStatus;
  svgExportAllowed?: boolean;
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

function pseudoStyleMap(value: unknown): StyleMap {
  const result = styleMap(value);
  const rawContent = record(value).content;
  if (rawContent === '""') {
    result.content = '""';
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
  for (const raw of value.slice(0, 40)) {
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
        const important = Array.isArray(obj.important)
          ? obj.important.filter(
              (p): p is string => typeof p === "string" && p in declarations,
            )
          : undefined;
        const context =
          typeof obj.context === "string"
            ? obj.context
                .replace(/[\r\n{}<>]/g, " ")
                .trim()
                .slice(0, 120)
            : "";
        rules.push({
          selector: selectorRaw || "matched",
          declarations,
          ...(important && important.length > 0 ? { important } : {}),
          ...(context ? { context } : {}),
        });
      }
    } else {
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
  let svgStatus: SvgStatus | undefined;
  let svgExportAllowed: boolean | undefined;
  if (typeof input.svg === "string" && input.svg.length <= 65536) {
    try {
      if (new TextEncoder().encode(input.svg).length <= 65536) {
        const pipeline = createSvgPipeline(input.svg, "", 65536);
        svgStatus = pipeline.status;
        svgExportAllowed = pipeline.exportDecision.allowed;
        if (pipeline.exportDecision.allowed) {
          svg = pipeline.exportDecision.svgText ?? pipeline.previewSource;
        }
      }
    } catch {
      svgStatus = "export_restricted";
      svgExportAllowed = false;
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
    before: pseudoStyleMap(input.before),
    after: pseudoStyleMap(input.after),
    inherited: styleMap(input.inherited, inheritedProperties),
    customProperties: customPropertyMap(input.customProperties),
    rules: parseRules(input.rules),
    inaccessible: Math.min(100, Math.trunc(dimension(input.inaccessible))),
    svg,
    ...(svgStatus ? { svgStatus } : {}),
    ...(svgExportAllowed !== undefined ? { svgExportAllowed } : {}),
  };
}

export function reconstructCss(details: ElementDetails): string {
  const targetSelector =
    details.tag === "svg" ? ".inspected-element, svg" : ".inspected-element";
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
  blocks.push(block(targetSelector, details.styles));
  if (Object.keys(details.before).length > 0) {
    blocks.push(block(`${targetSelector}::before`, details.before));
  }
  if (Object.keys(details.after).length > 0) {
    blocks.push(block(`${targetSelector}::after`, details.after));
  }
  return blocks.join("\n\n");
}

export function formatMatchedRules(details: ElementDetails): string {
  const lines = details.rules.map((rule, index) => {
    const imp = new Set(rule.important ?? []);
    const header = rule.context
      ? `/* Rule ${index + 1} (${rule.context}): ${rule.selector} */`
      : `/* Rule ${index + 1}: ${rule.selector} */`;
    return [
      header,
      ...Object.entries(rule.declarations).map(
        ([key, value]) =>
          `${key}: ${value}${imp.has(key) ? " !important" : ""};`,
      ),
    ].join("\n");
  });
  if (details.inaccessible > 0) {
    lines.push(
      `/* Partial cascade: ${details.inaccessible} cross-origin or inaccessible stylesheet(s) omitted */`,
    );
  }
  return lines.join("\n\n");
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
