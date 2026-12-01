import * as csstree from "css-tree";
import { parseSvgMotion } from "./animation";
import { SVG_BUDGETS, type SvgMotion, type SvgNodeStyle } from "./types";

// Only visual presentation values captured from inspected document computed styles.
export const SVG_VISUAL_PROPERTIES = [
  "color",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "visibility",
  "display",
  "vector-effect",
  "paint-order",
  "shape-rendering",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "clip-path",
  "mask",
  "stop-color",
  "stop-opacity",
  "filter",
  "mask-type",
  "mix-blend-mode",
  "isolation",
] as const;

const VISUAL_PROPERTY_SET = new Set<string>(SVG_VISUAL_PROPERTIES);

const BLEND_MODES = new Set([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);

const FORBIDDEN_ATRULES = new Set([
  "import",
  "font-face",
  "namespace",
  "document",
]);

const FORBIDDEN_PROPERTIES = new Set(["behavior", "-moz-binding", "binding"]);

const SAFE_RASTER_CSS_DATA_URL =
  /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[a-z0-9+/=\s]+$/i;

export function unescapeCssText(value: string): string {
  return value.replace(
    /\\([0-9a-fA-F]{1,6})\s?|\\([^\r\n\f])/g,
    (_, hex: string | undefined, char: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
          return "\uFFFD";
        }
        return String.fromCodePoint(code);
      }
      return char ?? "";
    },
  );
}

export function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i];
    }
  }
  return out;
}

export function isSafeCssUrlValue(rawUrl: string): boolean {
  const unescaped = stripControlChars(unescapeCssText(rawUrl)).trim();
  if (!unescaped) return false;
  if (/^#[\w.-]+$/.test(unescaped)) return true;
  if (
    SAFE_RASTER_CSS_DATA_URL.test(unescaped) &&
    unescaped.length <= SVG_BUDGETS.maxEmbeddedImageBytes
  ) {
    return true;
  }
  return false;
}

function hasUnsafeCssExpressionText(text: string): boolean {
  const normalized = stripControlChars(unescapeCssText(text))
    .replace(/\s+/g, "")
    .toLowerCase();
  return (
    normalized.includes("javascript:") ||
    normalized.includes("vbscript:") ||
    normalized.includes("expression(") ||
    normalized.includes("data:text/html") ||
    normalized.includes("data:image/svg+xml")
  );
}

function isSafeRawCssFragment(rawValue: string): boolean {
  if (hasUnsafeCssExpressionText(rawValue)) return false;
  const unescaped = stripControlChars(unescapeCssText(rawValue));
  if (/behavior\s*:|-moz-binding\s*:|@import\b|@font-face\b/i.test(unescaped)) {
    return false;
  }
  if (/url\s*\(|image-set\s*\(|-webkit-image-set\s*\(/i.test(unescaped)) {
    const matches = [...unescaped.matchAll(/url\s*\(\s*([^)]*)\s*\)/gi)];
    if (matches.length === 0) return false;
    return matches.every((m) => {
      const inner = (m[1] ?? "").trim().replace(/^(['"])(.*)\1$/, "$2");
      return isSafeCssUrlValue(inner);
    });
  }
  return true;
}

function inspectCssSubtree(node: csstree.CssNode): string | null {
  let violation: string | null = null;
  csstree.walk(node, {
    enter(child: csstree.CssNode) {
      if (violation) return;
      if (child.type === "Raw") {
        if (!isSafeRawCssFragment(child.value)) {
          violation = "css_unsafe_raw";
        }
        return;
      }
      if (child.type === "Atrule") {
        const name = unescapeCssText(child.name).toLowerCase();
        if (FORBIDDEN_ATRULES.has(name)) {
          violation = `css_atrule_${name}`;
          return;
        }
      }
      if (child.type === "Declaration") {
        const prop = unescapeCssText(child.property).toLowerCase();
        if (FORBIDDEN_PROPERTIES.has(prop)) {
          violation = `css_property_${prop}`;
          return;
        }
      }
      if (child.type === "Url") {
        if (!isSafeCssUrlValue(child.value)) {
          violation = "css_unsafe_url";
          return;
        }
      }
      if (child.type === "Function") {
        const fnName = unescapeCssText(child.name).toLowerCase();
        if (
          fnName === "expression" ||
          fnName === "-moz-binding" ||
          fnName === "src"
        ) {
          violation = `css_function_${fnName}`;
          return;
        }
        if (
          fnName === "url" ||
          fnName === "image-set" ||
          fnName === "-webkit-image-set"
        ) {
          let hasSafeUrl = false;
          let bad = false;
          csstree.walk(child, (arg) => {
            if (arg.type === "Url") {
              if (!isSafeCssUrlValue(arg.value)) bad = true;
              else hasSafeUrl = true;
            } else if (arg.type === "String") {
              if (!isSafeCssUrlValue(arg.value)) bad = true;
              else hasSafeUrl = true;
            }
          });
          if (bad || !hasSafeUrl) {
            violation = "css_unsafe_url_function";
            return;
          }
        }
      }
      if (
        child.type === "Identifier" &&
        hasUnsafeCssExpressionText(child.name)
      ) {
        violation = "css_unsafe_identifier";
        return;
      }
      if (child.type === "String" && hasUnsafeCssExpressionText(child.value)) {
        violation = "css_unsafe_string";
      }
    },
  });
  return violation;
}

export interface CssSanitizeResult {
  safe: boolean;
  css: string;
  violations: string[];
}

export function sanitizeSvgStylesheet(cssText: string): CssSanitizeResult {
  if (cssText.length > SVG_BUDGETS.maxStyleLength || cssText.includes("\0")) {
    return { safe: false, css: "", violations: ["css_oversize_or_null"] };
  }
  const violations: string[] = [];
  let parseErrors = 0;
  const ast = csstree.parse(cssText, {
    context: "stylesheet",
    onParseError() {
      parseErrors += 1;
    },
  });
  if (parseErrors > 0) {
    violations.push("css_parse_error");
  }
  if (ast.type !== "StyleSheet") {
    return { safe: false, css: "", violations: ["css_invalid_ast"] };
  }

  const kept: csstree.CssNode[] = [];
  for (const child of ast.children) {
    if (child.type === "Atrule") {
      const name = unescapeCssText(child.name).toLowerCase();
      if (FORBIDDEN_ATRULES.has(name)) {
        violations.push(`css_atrule_${name}`);
        continue;
      }
      const subViolation = inspectCssSubtree(child);
      if (subViolation) {
        violations.push(subViolation);
        continue;
      }
      kept.push(child);
      continue;
    }
    if (child.type === "Rule") {
      if (child.block?.type === "Block") {
        const safeDecls: csstree.CssNode[] = [];
        for (const decl of child.block.children) {
          const v = inspectCssSubtree(decl);
          if (v) {
            violations.push(v);
          } else {
            safeDecls.push(decl);
          }
        }
        if (safeDecls.length > 0) {
          const cloneRule: csstree.Rule = {
            ...child,
            block: {
              ...child.block,
              children: new csstree.List<csstree.CssNode>().fromArray(
                safeDecls,
              ),
            },
          };
          const ruleViolation = inspectCssSubtree(cloneRule.prelude);
          if (ruleViolation) {
            violations.push(ruleViolation);
          } else {
            kept.push(cloneRule);
          }
        }
      }
      continue;
    }
    const v = inspectCssSubtree(child);
    if (v) violations.push(v);
    else kept.push(child);
  }

  if (violations.length === 0) {
    return { safe: true, css: cssText, violations: [] };
  }
  const sanitizedAst: csstree.StyleSheet = {
    type: "StyleSheet",
    children: new csstree.List<csstree.CssNode>().fromArray(kept),
  };
  return {
    safe: false,
    css: kept.length > 0 ? csstree.generate(sanitizedAst) : "",
    violations: [...new Set(violations)],
  };
}

export function sanitizeSvgInlineStyle(styleText: string): CssSanitizeResult {
  if (
    styleText.length > SVG_BUDGETS.maxStyleLength ||
    styleText.includes("\0")
  ) {
    return { safe: false, css: "", violations: ["css_oversize_or_null"] };
  }
  if (!styleText.trim()) {
    return { safe: true, css: styleText, violations: [] };
  }
  const violations: string[] = [];
  let parseErrors = 0;
  const ast = csstree.parse(styleText, {
    context: "declarationList",
    onParseError() {
      parseErrors += 1;
    },
  });
  if (parseErrors > 0) {
    violations.push("css_parse_error");
  }
  if (ast.type !== "DeclarationList") {
    return { safe: false, css: "", violations: ["css_invalid_ast"] };
  }

  const kept: csstree.CssNode[] = [];
  for (const decl of ast.children) {
    if (decl.type !== "Declaration") {
      violations.push("css_unexpected_node");
      continue;
    }
    const v = inspectCssSubtree(decl);
    if (v) {
      violations.push(v);
    } else {
      kept.push(decl);
    }
  }

  if (violations.length === 0) {
    return { safe: true, css: styleText, violations: [] };
  }
  const sanitizedAst: csstree.DeclarationList = {
    type: "DeclarationList",
    children: new csstree.List<csstree.CssNode>().fromArray(kept),
  };
  return {
    safe: false,
    css: kept.length > 0 ? csstree.generate(sanitizedAst) : "",
    violations: [...new Set(violations)],
  };
}

export function safeEffectProperty(
  name: string,
  value: string,
): boolean | undefined {
  switch (name) {
    case "filter":
      return (
        value === "none" ||
        /^url\(\s*['"]?#[\w.-]{1,128}['"]?\s*\)$/.test(value)
      );
    case "mask-type":
      return value === "luminance" || value === "alpha";
    case "mix-blend-mode":
      return BLEND_MODES.has(value);
    case "isolation":
      return value === "auto" || value === "isolate";
    default:
      return undefined;
  }
}

export function safeVisualValue(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 256) return null;
  if (/url\s*\(/i.test(value)) {
    const match = /^url\(\s*['"]?(#[\w.-]{1,128})['"]?\s*\)$/.exec(
      value.trim(),
    );
    return match?.[1] ? `url(${match[1]})` : null;
  }
  return /^[a-z0-9#.,% ()+-]+$/i.test(value) &&
    !/(?:var|attr)\s*\(/i.test(value)
    ? value
    : null;
}

export function parseSvgNodes(value: unknown): SvgNodeStyle[] {
  if (!Array.isArray(value)) return [];
  const result: SvgNodeStyle[] = [];
  const seen = new Set<number>();
  let motionCount = 0;
  for (const item of value.slice(0, SVG_BUDGETS.maxNodeStylesPerSvg)) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as Record<string, unknown>;
    const { index, tag } = raw;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= SVG_BUDGETS.maxNodeStylesPerSvg ||
      seen.has(index) ||
      typeof tag !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(tag)
    ) {
      continue;
    }
    const values: Record<string, string> = {};
    if (typeof raw.values === "object" && raw.values !== null) {
      for (const key of VISUAL_PROPERTY_SET) {
        const v = safeVisualValue((raw.values as Record<string, unknown>)[key]);
        if (v !== null && safeEffectProperty(key, v) !== false) {
          values[key] = v;
        }
      }
    }
    const motion: SvgMotion[] = [];
    if (Array.isArray(raw.motion)) {
      for (const candidate of raw.motion.slice(0, 4)) {
        if (motionCount >= SVG_BUDGETS.maxAnimationsPerSvg) break;
        const parsed = parseSvgMotion(candidate);
        if (!parsed || motion.some((m) => m.property === parsed.property)) {
          continue;
        }
        motion.push(parsed);
        motionCount += 1;
      }
    }
    seen.add(index);
    result.push({ index, tag, values, ...(motion.length ? { motion } : {}) });
  }
  return result;
}
