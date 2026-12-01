import { validateStaticSvg } from "./content";
import { FILTER_PRIMITIVES } from "./svg-effects";
import { parseSvgNodes, type SvgNodeStyle } from "./svg-style";

const NS = "http://www.w3.org/2000/svg";
const MAX_BYTES = 64 * 1024;
const MAX_TOTAL = 1024 * 1024;
const MAX_RESULTS = 60;
const DRAWABLE = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "use",
]);

export interface SvgHint {
  color?: string;
  fill?: string;
  stroke?: string;
  bounds?: [number, number, number, number];
  nodes?: SvgNodeStyle[];
}

export interface ResolvedSvg {
  code: string;
  original?: string;
  name?: string;
}

export function parseSvgHint(value: unknown): SvgHint {
  if (typeof value !== "object" || value === null) return {};
  const raw = value as Record<string, unknown>;
  const hint: SvgHint = {};
  for (const key of ["color", "fill", "stroke"] as const) {
    const color = raw[key];
    if (
      typeof color === "string" &&
      color.length <= 80 &&
      /^(?:none|transparent|#[0-9a-f]{3,8}|rgba?\([0-9.,% /+-]+\))$/i.test(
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

function numericSize(value: string | null): number | null {
  if (!value || !/^\d+(?:\.\d+)?(?:px)?$/.test(value)) return null;
  const number = Number.parseFloat(value);
  return number > 0 && number <= 65536 ? number : null;
}

function viewport(element: Element): string | null {
  const box = validViewBox(element.getAttribute("viewBox"));
  if (box) return box;
  const width = numericSize(element.getAttribute("width"));
  const height = numericSize(element.getAttribute("height"));
  return width && height ? ["0", "0", width, height].join(" ") : null;
}

function safeCode(code: string): boolean {
  try {
    const bytes = new TextEncoder().encode(code);
    return bytes.length <= MAX_BYTES && validateStaticSvg(bytes);
  } catch {
    return false;
  }
}

function ids(root: Element): Map<string, Element | null> {
  const result = new Map<string, Element | null>();
  for (const element of [root, ...root.querySelectorAll("[id]")]) {
    const id = element.getAttribute("id");
    if (!id || !/^[\w.-]{1,128}$/.test(id)) continue;
    result.set(id, result.has(id) ? null : element);
  }
  return result;
}

function refs(element: Element): string[] {
  const result: string[] = [];
  for (const attribute of element.attributes) {
    if (attribute.localName === "href" && attribute.value.startsWith("#")) {
      result.push(attribute.value.slice(1));
    }
    for (const match of attribute.value.matchAll(/url\(\s*#([\w.-]+)\s*\)/gi)) {
      if (match[1]) result.push(match[1]);
    }
  }
  return result;
}

// Copy only referenced validated definitions. Bound reference expansion,
// reject missing/ambiguous IDs and cycles, and never load external resources.
function resolveReferences(
  root: Element,
  local: Map<string, Element | null>,
  global: Map<string, Element | null>,
): boolean {
  const index = ids(root);
  const visiting = new Set<Element>();
  const costs = new Map<Element, number>();
  let budget = 0;
  let defs: Element | undefined;

  function resolve(id: string): Element | null {
    if (index.has(id)) return index.get(id) ?? null;
    const source = local.has(id) ? local.get(id) : global.get(id);
    if (!source || source.localName === "svg") return null;
    const clone = source.cloneNode(true) as Element;
    const additions = ids(clone);
    for (const [key, value] of additions) {
      if (!value || index.has(key)) return null;
    }
    if (!defs) {
      defs = root.ownerDocument.createElementNS(NS, "defs");
      root.prepend(defs);
    }
    defs.append(clone);
    for (const [key, value] of additions) index.set(key, value);
    return clone;
  }

  function visit(element: Element, depth: number): number {
    if (depth > 32 || visiting.has(element)) throw new Error("svg cycle");
    const cached = costs.get(element);
    if (cached !== undefined) return cached;
    if (++budget > 5000) throw new Error("svg limit");
    visiting.add(element);
    let cost = 1;
    for (const id of refs(element)) {
      const target = resolve(id);
      if (!target) throw new Error("svg reference");
      cost += visit(target, depth + 1);
      if (cost > 5000) throw new Error("svg expansion");
    }
    for (const child of [...element.children]) {
      cost += visit(child, depth + 1);
      if (cost > 5000) throw new Error("svg expansion");
    }
    visiting.delete(element);
    costs.set(element, cost);
    return cost;
  }

  try {
    visit(root, 0);
    return true;
  } catch {
    return false;
  }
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
  const pad = Math.min(128, stroke / 2 + 1);
  return validViewBox([x - pad, y - pad, w + pad * 2, h + pad * 2].join(" "));
}

function applyNodeStyles(root: Element, nodes: SvgNodeStyle[]) {
  const elements = [root, ...root.querySelectorAll("*")];
  for (const node of nodes) {
    const element = elements[node.index];
    if (!element || element.localName !== node.tag) continue;
    if (
      element.localName === "filter" ||
      FILTER_PRIMITIVES.has(element.localName)
    ) {
      continue;
    }
    const values = node.values;
    // Computed values override captured inline declarations of the same property.
    const style = (element.getAttribute("style") ?? "")
      .split(";")
      .filter((part) => {
        const key = part.split(":", 1)[0]?.trim().toLowerCase() ?? "";
        return key && !Object.hasOwn(values, key);
      })
      .join(";");
    const declarations = style ? [style] : [];
    for (const [key, value] of Object.entries(values)) {
      if (["mix-blend-mode", "isolation", "mask-type"].includes(key)) {
        declarations.push(`${key}:${value}`);
      } else {
        element.setAttribute(key, value);
      }
    }
    if (declarations.length) {
      element.setAttribute("style", declarations.join(";"));
    } else {
      element.removeAttribute("style");
    }
    for (const motion of node.motion ?? []) {
      const first = motion.values[0];
      if (first !== undefined) element.setAttribute(motion.property, first);
      const animate = root.ownerDocument.createElementNS(NS, "animate");
      animate.setAttribute("attributeName", motion.property);
      animate.setAttribute("values", motion.values.join(";"));
      animate.setAttribute("keyTimes", motion.times.join(";"));
      animate.setAttribute("dur", `${motion.duration}ms`);
      animate.setAttribute("repeatCount", String(motion.repeat));
      animate.setAttribute("calcMode", "linear");
      element.append(animate);
    }
  }
}

function applyViewport(root: Element, viewBox: string, hint: SvgHint) {
  root.setAttribute("viewBox", viewBox);
  const [, , w, h] = viewBox.split(" ");
  if (!numericSize(root.getAttribute("width")) && w) {
    root.setAttribute("width", w);
  }
  if (!numericSize(root.getAttribute("height")) && h) {
    root.setAttribute("height", h);
  }
  for (const key of ["color", "fill", "stroke"] as const) {
    const value = hint[key];
    if (value && !root.hasAttribute(key)) root.setAttribute(key, value);
  }
}

// Preserve original source separately. All generated nodes stay detached
// from the extension document and pass the existing static SVG validator.
export function resolveInlineSvgs(
  sources: string[],
  hints: SvgHint[] = [],
): ResolvedSvg[] {
  const results: ResolvedSvg[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const parsed: {
    code: string;
    root: Element;
    local: Map<string, Element | null>;
    hint: SvgHint;
  }[] = [];
  const global = new Map<string, Element | null>();

  function add(code: string, original?: string, name?: string) {
    if (results.length >= MAX_RESULTS || seen.has(code) || !safeCode(code)) {
      return;
    }
    const raw = code !== original ? original : undefined;
    const size =
      new TextEncoder().encode(code).length +
      (raw ? new TextEncoder().encode(raw).length : 0);
    if (bytes + size > MAX_TOTAL) return;
    bytes += size;
    seen.add(code);
    results.push({
      code,
      ...(raw ? { original: raw } : {}),
      ...(name ? { name } : {}),
    });
  }

  for (const [i, code] of sources.slice(0, 60).entries()) {
    if (!safeCode(code)) continue;
    const hint = hints[i] ?? {};
    if (
      !Object.keys(hint).length &&
      !/<(?:defs|symbol|use)\b|\bid\s*=|url\(/i.test(code) &&
      /<(?:path|rect|circle|ellipse|line|polyline|polygon|text)\b/i.test(code)
    ) {
      add(code);
      continue;
    }
    const root = new DOMParser().parseFromString(
      code,
      "image/svg+xml",
    ).documentElement;
    applyNodeStyles(root, hint.nodes ?? []);
    const local = ids(root);
    for (const [id, value] of local) {
      global.set(id, global.has(id) ? null : value);
    }
    parsed.push({ code, root, local, hint });
  }

  for (const { code, root, local, hint } of parsed) {
    if (results.length >= MAX_RESULTS) break;
    if ([...root.children].some((child) => DRAWABLE.has(child.localName))) {
      const clone = root.cloneNode(true) as Element;
      applyViewport(
        clone,
        viewport(root) ?? measuredViewBox(hint) ?? "0 0 24 24",
        hint,
      );
      if (resolveReferences(clone, local, global)) {
        add(new XMLSerializer().serializeToString(clone), code);
      }
      continue;
    }

    // A defs/symbol library is not itself a visible image.
    const candidates = [...root.querySelectorAll("defs > [id], symbol[id]")];
    for (const target of candidates) {
      if (results.length >= MAX_RESULTS) break;
      const id = target.getAttribute("id");
      if (
        !id ||
        local.get(id) !== target ||
        (!DRAWABLE.has(target.localName) && target.localName !== "symbol")
      ) {
        continue;
      }
      if (target.closest("symbol") && target.localName !== "symbol") continue;
      const clone = root.ownerDocument.createElementNS(NS, "svg");
      applyViewport(
        clone,
        viewport(target) ?? viewport(root) ?? "0 0 24 24",
        hint,
      );
      const use = root.ownerDocument.createElementNS(NS, "use");
      use.setAttribute("href", `#${id}`);
      if (target.localName === "symbol") {
        use.setAttribute("width", "100%");
        use.setAttribute("height", "100%");
      }
      clone.append(use);
      if (resolveReferences(clone, local, global)) {
        add(
          new XMLSerializer().serializeToString(clone),
          code,
          `sprite-${id.replace(/^\.+/, "").slice(0, 80)}.svg`,
        );
      }
    }
  }
  return results;
}
