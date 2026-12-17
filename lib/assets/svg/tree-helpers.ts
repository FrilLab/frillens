import { parseSvgNodes } from "./styles";
import { SVG_NS, type SvgHint, type SvgNodeStyle } from "./types";

const SKIP_STYLE_ANCESTORS =
  "defs, symbol, filter, mask, clipPath, pattern, marker";

const FILTER_AND_PAINT_TAGS = new Set([
  "filter",
  "mask",
  "clipPath",
  "pattern",
  "marker",
  "linearGradient",
  "radialGradient",
  "feBlend",
  "feColorMatrix",
  "feComponentTransfer",
  "feComposite",
  "feConvolveMatrix",
  "feDiffuseLighting",
  "feDisplacementMap",
  "feDistantLight",
  "feDropShadow",
  "feFlood",
  "feFuncA",
  "feFuncB",
  "feFuncG",
  "feFuncR",
  "feGaussianBlur",
  "feImage",
  "feMerge",
  "feMergeNode",
  "feMorphology",
  "feOffset",
  "fePointLight",
  "feSpecularLighting",
  "feSpotLight",
  "feTile",
  "feTurbulence",
]);

// Standard SVG initial values: computed defaults matching these should never
// be injected onto elements unnecessarily.
const SVG_INITIAL_VALUES: Record<string, Set<string>> = {
  fill: new Set(["rgb(0, 0, 0)", "#000", "#000000", "black"]),
  "fill-opacity": new Set(["1"]),
  "fill-rule": new Set(["nonzero"]),
  stroke: new Set(["none"]),
  "stroke-width": new Set(["1px", "1"]),
  "stroke-opacity": new Set(["1"]),
  "stroke-linecap": new Set(["butt"]),
  "stroke-linejoin": new Set(["miter"]),
  "stroke-miterlimit": new Set(["4"]),
  "stroke-dasharray": new Set(["none"]),
  "stroke-dashoffset": new Set(["0px", "0"]),
  opacity: new Set(["1"]),
  visibility: new Set(["visible"]),
  display: new Set(["inline"]),
  "vector-effect": new Set(["none"]),
  "paint-order": new Set(["normal"]),
  "shape-rendering": new Set(["auto"]),
  "font-style": new Set(["normal"]),
  "font-weight": new Set(["400", "normal"]),
  "text-anchor": new Set(["start"]),
  "clip-path": new Set(["none"]),
  mask: new Set(["none"]),
  "stop-color": new Set(["rgb(0, 0, 0)", "#000", "#000000", "black"]),
  "stop-opacity": new Set(["1"]),
  filter: new Set(["none"]),
  "mask-type": new Set(["luminance"]),
  "mix-blend-mode": new Set(["normal"]),
  isolation: new Set(["auto"]),
};

const CSS_ONLY_STYLE_PROPERTIES = new Set([
  "mix-blend-mode",
  "isolation",
  "mask-type",
]);

export function parseSvgHint(value: unknown): SvgHint {
  if (typeof value !== "object" || value === null) return {};
  const raw = value as Record<string, unknown>;
  const hint: SvgHint = {};
  for (const key of ["color", "fill", "stroke"] as const) {
    const color = raw[key];
    if (
      typeof color === "string" &&
      color.length <= 80 &&
      /^(?:none|transparent|#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([^)]+\))$/i.test(
        color,
      )
    ) {
      hint[key] = color;
    }
  }
  if (Array.isArray(raw.bounds) && raw.bounds.length === 4) {
    const [x, y, w, h] = raw.bounds;
    if (
      [x, y, w, h].every(
        (n) =>
          typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 65536,
      ) &&
      w > 0 &&
      h > 0
    ) {
      hint.bounds = [x, y, w, h];
    }
  }
  if (typeof raw.reducedMotion === "boolean") {
    hint.reducedMotion = raw.reducedMotion;
  }
  if (typeof raw.baseUri === "string" && raw.baseUri.length <= 8192) {
    try {
      const parsed = new URL(raw.baseUri);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password
      ) {
        parsed.hash = "";
        hint.baseUri = parsed.href;
      }
    } catch {}
  }
  const nodes = parseSvgNodes(raw.nodes);
  if (nodes.length) hint.nodes = nodes;
  return hint;
}

export function validViewBox(value: string | null): string | null {
  if (!value || value.length > 120) return null;
  const parts = value
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const [x, y, w, h] = parts;
  if (
    parts.length !== 4 ||
    x === undefined ||
    y === undefined ||
    w === undefined ||
    h === undefined ||
    !parts.every((n) => Number.isFinite(n) && Math.abs(n) <= 65536) ||
    w <= 0 ||
    h <= 0
  ) {
    return null;
  }
  return parts.join(" ");
}

export function numericSize(value: string | null): number | null {
  if (!value || !/^\d+(?:\.\d+)?(?:px)?$/.test(value)) return null;
  const number = Number.parseFloat(value);
  return number > 0 && number <= 65536 ? number : null;
}

export function viewport(element: Element): string | null {
  const box = validViewBox(element.getAttribute("viewBox"));
  if (box) return box;
  const width = numericSize(element.getAttribute("width"));
  const height = numericSize(element.getAttribute("height"));
  return width && height ? ["0", "0", width, height].join(" ") : null;
}

export function measuredViewBox(hint: SvgHint): string | null {
  if (!hint.bounds) return null;
  const [x, y, w, h] = hint.bounds;
  let stroke = 0;
  for (const node of hint.nodes ?? []) {
    if (node.values.stroke === "none") continue;
    const width = Number.parseFloat(node.values["stroke-width"] ?? "0");
    if (Number.isFinite(width)) stroke = Math.max(stroke, width);
  }
  const pad = Math.min(128, stroke > 0 ? stroke / 2 + 1 : 0);
  return validViewBox([x - pad, y - pad, w + pad * 2, h + pad * 2].join(" "));
}

export function collectIds(root: Element): Map<string, Element | null> {
  const result = new Map<string, Element | null>();
  for (const element of [root, ...root.querySelectorAll("[id]")]) {
    const id = element.getAttribute("id");
    if (!id || !/^[\w.-]{1,128}$/.test(id)) continue;
    result.set(id, result.has(id) ? null : element);
  }
  return result;
}

export function extractLocalRefs(element: Element): string[] {
  const result: string[] = [];
  for (const attribute of element.attributes) {
    if (
      (attribute.localName === "href" || attribute.name === "xlink:href") &&
      attribute.value.startsWith("#")
    ) {
      result.push(attribute.value.slice(1));
    }
    for (const match of attribute.value.matchAll(
      /url\(\s*['"]?#([\w.-]+)['"]?\s*\)/gi,
    )) {
      if (match[1]) result.push(match[1]);
    }
  }
  return result;
}

export function renameIdsInSubtree(
  subtree: Element,
  existing: Map<string, Element | null>,
  counter: { value: number },
): Map<string, Element | null> {
  const renames = new Map<string, string>();
  for (const el of [subtree, ...subtree.querySelectorAll("[id]")]) {
    const id = el.getAttribute("id");
    if (!id) continue;
    if (existing.has(id)) {
      let next = `${id}__r${++counter.value}`;
      while (existing.has(next) || renames.has(next)) {
        next = `${id}__r${++counter.value}`;
      }
      renames.set(id, next);
      el.setAttribute("id", next);
    }
  }
  if (renames.size > 0) {
    for (const el of [subtree, ...subtree.querySelectorAll("*")]) {
      for (const attr of [...el.attributes]) {
        if (
          (attr.localName === "href" || attr.name === "xlink:href") &&
          attr.value.startsWith("#")
        ) {
          const target = renames.get(attr.value.slice(1));
          if (target) el.setAttribute(attr.name, `#${target}`);
        } else if (attr.value.includes("url(")) {
          const updated = attr.value.replace(
            /url\(\s*(['"]?)#([\w.-]+)\1\s*\)/gi,
            (full, quote: string, refId: string) => {
              const next = renames.get(refId);
              return next ? `url(${quote}#${next}${quote})` : full;
            },
          );
          if (updated !== attr.value) el.setAttribute(attr.name, updated);
        }
      }
    }
  }
  return collectIds(subtree);
}

function getInlineStyleMap(element: Element): Map<string, string> {
  const map = new Map<string, string>();
  const raw = element.getAttribute("style") ?? "";
  for (const part of raw.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (key && val) map.set(key, val);
  }
  return map;
}

function isSvgInitialDefault(property: string, value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return SVG_INITIAL_VALUES[property]?.has(normalized) ?? false;
}

export function applyNodeStyles(
  root: Element,
  nodes: SvgNodeStyle[],
  hint: SvgHint,
): { styleChanged: boolean; animationReconstructed: boolean } {
  const elements = [root, ...root.querySelectorAll("*")];
  let styleChanged = false;
  let animationReconstructed = false;

  // Apply root color if any descendant or root uses currentColor.
  if (hint.color && !root.hasAttribute("color")) {
    const markup = root.outerHTML ?? "";
    if (/currentColor/i.test(markup)) {
      root.setAttribute("color", hint.color);
      styleChanged = true;
    }
  }

  for (const node of nodes) {
    const element = elements[node.index];
    if (!element || element.localName !== node.tag) continue;
    if (
      FILTER_AND_PAINT_TAGS.has(element.localName) ||
      (element.closest(SKIP_STYLE_ANCESTORS) && element.localName !== "stop")
    ) {
      continue;
    }

    const inlineMap = getInlineStyleMap(element);
    const cssDeclarations: string[] = [];
    for (const [k, v] of inlineMap) {
      if (
        !Object.hasOwn(node.values, k) ||
        (!/var\(|currentColor/i.test(v) && element !== root)
      ) {
        cssDeclarations.push(`${k}:${v}`);
      }
    }

    let nodeCssUpdated = false;
    for (const [key, value] of Object.entries(node.values)) {
      if (key === "color") {
        if (
          element === root &&
          !root.hasAttribute("color") &&
          /currentColor/i.test(root.innerHTML ?? "")
        ) {
          root.setAttribute("color", value);
          styleChanged = true;
        }
        continue;
      }

      const attrVal = element.getAttribute(key);
      const styleVal = inlineMap.get(key);
      const explicitVal = styleVal ?? attrVal;

      // Preserve existing valid SVG attributes unless they rely on CSS var() or currentColor.
      if (explicitVal && !/var\(|currentColor/i.test(explicitVal)) {
        continue;
      }

      // Skip injecting initial SVG defaults when not explicitly set.
      if (!explicitVal && isSvgInitialDefault(key, value)) {
        continue;
      }

      if (CSS_ONLY_STYLE_PROPERTIES.has(key)) {
        cssDeclarations.push(`${key}:${value}`);
        nodeCssUpdated = true;
        styleChanged = true;
      } else {
        if (styleVal && /var\(|currentColor/i.test(styleVal)) {
          cssDeclarations.push(`${key}:${value}`);
          nodeCssUpdated = true;
        } else {
          element.setAttribute(key, value);
        }
        styleChanged = true;
      }
    }

    if (nodeCssUpdated) {
      element.setAttribute("style", cssDeclarations.join(";"));
    }

    if (!hint.reducedMotion) {
      for (const motion of node.motion ?? []) {
        const first = motion.values[0];
        if (first !== undefined && !element.hasAttribute(motion.property)) {
          element.setAttribute(motion.property, first);
        }
        const animate = root.ownerDocument.createElementNS(SVG_NS, "animate");
        animate.setAttribute("attributeName", motion.property);
        animate.setAttribute("values", motion.values.join(";"));
        animate.setAttribute("keyTimes", motion.times.join(";"));
        animate.setAttribute("dur", `${motion.duration}ms`);
        animate.setAttribute("repeatCount", String(motion.repeat));
        animate.setAttribute("calcMode", "linear");
        element.append(animate);
        animationReconstructed = true;
        styleChanged = true;
      }
    }
  }

  return { styleChanged, animationReconstructed };
}

export function applyViewport(
  root: Element,
  viewBox: string,
  hint: SvgHint,
): boolean {
  let changed = false;
  if (root.getAttribute("viewBox") !== viewBox) {
    root.setAttribute("viewBox", viewBox);
    changed = true;
  }
  const [, , w, h] = viewBox.split(" ");
  if (!numericSize(root.getAttribute("width")) && w) {
    root.setAttribute("width", w);
    changed = true;
  }
  if (!numericSize(root.getAttribute("height")) && h) {
    root.setAttribute("height", h);
    changed = true;
  }
  for (const key of ["color", "fill", "stroke"] as const) {
    const value = hint[key];
    if (value && !root.hasAttribute(key) && key === "color") {
      if (/currentColor/i.test(root.outerHTML ?? "")) {
        root.setAttribute(key, value);
        changed = true;
      }
    }
  }
  return changed;
}
