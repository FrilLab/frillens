import { parseSvgXml } from "./parse";
import { auditSvgTree, verifyReferenceGraph } from "./security";
import { parseSvgNodes } from "./styles";
import {
  type ResolvedSvg,
  SVG_BUDGETS,
  SVG_NS,
  type SvgDiagnostic,
  type SvgHint,
  type SvgNodeStyle,
} from "./types";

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
  "image",
]);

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

function collectIds(root: Element): Map<string, Element | null> {
  const result = new Map<string, Element | null>();
  for (const element of [root, ...root.querySelectorAll("[id]")]) {
    const id = element.getAttribute("id");
    if (!id || !/^[\w.-]{1,128}$/.test(id)) continue;
    result.set(id, result.has(id) ? null : element);
  }
  return result;
}

function extractLocalRefs(element: Element): string[] {
  const result: string[] = [];
  for (const attribute of element.attributes) {
    if (attribute.localName === "href" && attribute.value.startsWith("#")) {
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

function renameIdsInSubtree(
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
        if (attr.localName === "href" && attr.value.startsWith("#")) {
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

function resolveReferences(
  root: Element,
  local: Map<string, Element | null>,
  global: Map<string, Element | null>,
): { ok: boolean; changed: boolean; reason?: string } {
  const index = collectIds(root);
  const visiting = new Set<Element>();
  const costs = new Map<Element, number>();
  const counter = { value: 0 };
  let budget = 0;
  let changed = false;
  let defs: Element | undefined;

  function resolve(id: string): Element | null {
    if (index.has(id)) return index.get(id) ?? null;
    const source = local.has(id) ? local.get(id) : global.get(id);
    if (!source || source.localName === "svg") return null;
    const clone = source.cloneNode(true) as Element;
    const additions = renameIdsInSubtree(clone, index, counter);
    if (!defs) {
      defs = root.ownerDocument.createElementNS(SVG_NS, "defs");
      root.prepend(defs);
    }
    defs.append(clone);
    for (const [key, value] of additions) {
      index.set(key, value);
    }
    // Ensure cloned root keeps target id if it was not renamed.
    if (!index.has(id)) index.set(id, clone);
    changed = true;
    return clone;
  }

  function visit(element: Element, depth: number): number {
    if (depth > SVG_BUDGETS.maxRefDepth || visiting.has(element)) {
      throw new Error(
        visiting.has(element) ? "cyclic_reference" : "ref_depth_exceeded",
      );
    }
    const cached = costs.get(element);
    if (cached !== undefined) return cached;
    if (++budget > SVG_BUDGETS.maxRefExpansion) {
      throw new Error("reference_expansion_exceeded");
    }
    visiting.add(element);
    let cost = 1;
    for (const id of extractLocalRefs(element)) {
      const target = resolve(id);
      if (!target) throw new Error("missing_reference");
      cost += visit(target, depth + 1);
      if (cost > SVG_BUDGETS.maxRefExpansion) {
        throw new Error("reference_expansion_exceeded");
      }
    }
    for (const child of [...element.children]) {
      cost += visit(child, depth + 1);
      if (cost > SVG_BUDGETS.maxRefExpansion) {
        throw new Error("reference_expansion_exceeded");
      }
    }
    visiting.delete(element);
    costs.set(element, cost);
    return cost;
  }

  try {
    visit(root, 0);
    return { ok: true, changed };
  } catch (error) {
    return {
      ok: false,
      changed,
      reason: error instanceof Error ? error.message : "reference_failed",
    };
  }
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

function applyNodeStyles(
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
        // Apply color only if element or subtree uses currentColor or had var()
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

      // For root <svg>, avoid overriding inherited fill/stroke if root already has none/currentColor
      // unless external CSS changed it on a non-root drawable node or root had var().
      if (CSS_ONLY_STYLE_PROPERTIES.has(key)) {
        cssDeclarations.push(`${key}:${value}`);
        nodeCssUpdated = true;
        styleChanged = true;
      } else {
        // Resolve var() or external CSS class presentation on this element.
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

function applyViewport(root: Element, viewBox: string, hint: SvgHint): boolean {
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

function isDefinitionOnlySprite(root: Element): boolean {
  const widthAttr = root.getAttribute("width");
  const heightAttr = root.getAttribute("height");
  const zeroSized = widthAttr === "0" || heightAttr === "0";
  const directDrawables = [...root.children].filter((child) =>
    DRAWABLE.has(child.localName),
  );
  if (directDrawables.length === 0) {
    return root.querySelector("defs > [id], symbol[id]") !== null;
  }
  // Hidden sprite sheet using <g id="..."> directly under a 0x0 <svg>.
  if (
    zeroSized &&
    directDrawables.every(
      (child) => child.localName === "g" && child.hasAttribute("id"),
    )
  ) {
    return true;
  }
  return false;
}

function isStandaloneSvg(
  root: Element,
  localIds: Map<string, Element | null>,
  hint: SvgHint,
): boolean {
  if (isDefinitionOnlySprite(root)) return false;
  if (!viewport(root)) return false;
  if (hint.nodes?.some((n) => (n.motion?.length ?? 0) > 0)) return false;
  if (verifyReferenceGraph(root) !== null) return false;

  const markup = root.outerHTML ?? "";
  if (/var\s*\(--/i.test(markup)) return false;
  if (/currentColor/i.test(markup) && hint.color) return false;

  // Check if any local reference points outside this SVG.
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const ref of extractLocalRefs(el)) {
      if (!localIds.has(ref)) return false;
    }
    if (el.hasAttribute("class") && !root.querySelector("style")) {
      // Has class attribute without internal <style>; inspect if computed styles differ.
      if (hint.nodes?.some((n) => Object.keys(n.values).length > 0)) {
        return false;
      }
    }
  }
  return true;
}

function diagnosticFailure(
  reason: string,
  stage: SvgDiagnostic["stage"] = "reconstruction",
): SvgDiagnostic {
  return {
    stage,
    status: "rendering_failed",
    reason,
  };
}

// Preserve original source separately. Use reconstruction only when the original
// SVG is not independently renderable or depends on the inspected document.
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
    failedDiagnostic?: SvgDiagnostic;
  }[] = [];
  const global = new Map<string, Element | null>();

  function add(entry: ResolvedSvg) {
    if (
      results.length >= SVG_BUDGETS.maxInlineResults ||
      seen.has(entry.code)
    ) {
      return;
    }
    const codeBytes = new TextEncoder().encode(entry.code).length;
    if (codeBytes > SVG_BUDGETS.maxInlineBytes) return;
    const rawBytes = entry.original
      ? new TextEncoder().encode(entry.original).length
      : 0;
    const size = codeBytes + rawBytes;
    if (bytes + size > SVG_BUDGETS.maxInlineTotalBytes) return;
    bytes += size;
    seen.add(entry.code);
    results.push(entry);
  }

  for (const [i, code] of sources
    .slice(0, SVG_BUDGETS.maxInlineResults)
    .entries()) {
    const hint = hints[i] ?? {};
    let root: Element;
    try {
      const parsedDoc = parseSvgXml(code);
      root = parsedDoc.root;
    } catch {
      continue;
    }

    const local = collectIds(root);
    for (const [id, value] of local) {
      global.set(id, global.has(id) ? null : value);
    }

    parsed.push({ code, root, local, hint });
  }

  for (const { code, root, local, hint } of parsed) {
    if (results.length >= SVG_BUDGETS.maxInlineResults) break;

    if (!isDefinitionOnlySprite(root)) {
      // Standalone inline SVGs keep their exact original markup untouched.
      if (isStandaloneSvg(root, local, hint)) {
        add({ code, reconstructed: false });
        continue;
      }

      const clone = root.cloneNode(true) as Element;
      const { styleChanged, animationReconstructed } = applyNodeStyles(
        clone,
        hint.nodes ?? [],
        hint,
      );
      const box = viewport(clone) ?? measuredViewBox(hint) ?? "0 0 24 24";
      const viewportChanged = applyViewport(clone, box, hint);
      const refOutcome = resolveReferences(clone, local, global);

      if (!refOutcome.ok) {
        // Retain the original asset with its diagnostic state instead of silently dropping it.
        add({
          code,
          original: code,
          reconstructed: false,
          diagnostic: diagnosticFailure(
            refOutcome.reason ?? "reference_failed",
          ),
        });
        continue;
      }

      if (!styleChanged && !viewportChanged && !refOutcome.changed) {
        add({ code, reconstructed: false });
        continue;
      }

      const serialized = new XMLSerializer().serializeToString(clone);
      // Verify reconstructed output has no new policy issues if original was clean.
      const originalViolations = auditSvgTree(root);
      const reconstructedViolations = auditSvgTree(clone);
      if (
        originalViolations.length === 0 &&
        reconstructedViolations.length > 0
      ) {
        add({
          code,
          original: code,
          reconstructed: false,
          diagnostic: diagnosticFailure(
            reconstructedViolations[0] ?? "reconstruction_policy_failed",
          ),
        });
        continue;
      }

      add({
        code: serialized,
        ...(serialized !== code ? { original: code } : {}),
        reconstructed: serialized !== code,
        hasReconstructedAnimation: animationReconstructed,
      });
      continue;
    }

    // A definition library is one asset. Consumer SVGs still resolve their
    // own references through the shared index above.
    if (spriteTargets(root, local).length) {
      add({ code, name: "sprite.svg", reconstructed: false });
    }
  }

  return results;
}

interface SpriteTarget {
  id: string;
  box: string;
  symbol: boolean;
}

function spriteTargets(
  root: Element,
  local: Map<string, Element | null>,
): SpriteTarget[] {
  const targets: SpriteTarget[] = [];
  for (const target of root.querySelectorAll(
    "defs > [id], symbol[id], svg > g[id]",
  )) {
    const id = target.getAttribute("id");
    if (
      !id ||
      target.namespaceURI !== SVG_NS ||
      local.get(id) !== target ||
      target.parentElement?.closest("symbol") ||
      (!DRAWABLE.has(target.localName) && target.localName !== "symbol")
    ) {
      continue;
    }
    const box = viewport(target) ?? viewport(root) ?? "0 0 24 24";
    const [, , width, height] = box.split(" ").map(Number);
    if (
      width === undefined ||
      height === undefined ||
      width > 16_384 ||
      height > 16_384 ||
      width * height > SVG_BUDGETS.maxDecodedPixels
    ) {
      continue;
    }
    targets.push({ id, box, symbol: target.localName === "symbol" });
  }
  return targets;
}

export interface SvgSprite {
  count: number;
  preview: (
    limit?: number,
    columns?: number,
  ) => { source: string; count: number } | null;
}

/** Render definitions together, solely for display. Never export this grid. */
export function inspectSvgSprite(source: string): SvgSprite | null {
  if (!/<(?:[\w.-]+:)?(?:symbol|defs|g)\b/.test(source)) return null;
  try {
    const { root } = parseSvgXml(source);
    if (!isDefinitionOnlySprite(root) || auditSvgTree(root).length) {
      return null;
    }
    const local = collectIds(root);
    const targets = spriteTargets(root, local);
    if (!targets.length) return null;

    return {
      count: targets.length,
      preview(limit = targets.length, columns = 12) {
        const count = Math.min(targets.length, Math.max(0, Math.floor(limit)));
        const cols = Math.min(count, Math.max(1, Math.floor(columns)), 24);
        if (!count || !cols) return null;
        try {
          const cell = 32;
          const width = cols * cell;
          const height = Math.ceil(count / cols) * cell;
          const grid = root.ownerDocument.createElementNS(SVG_NS, "svg");
          applyViewport(grid, `0 0 ${width} ${height}`, {});
          for (const key of [
            "color",
            "fill",
            "fill-opacity",
            "fill-rule",
            "stroke",
            "stroke-width",
            "stroke-linecap",
            "stroke-linejoin",
            "stroke-opacity",
          ]) {
            const value = root.getAttribute(key);
            if (value !== null) grid.setAttribute(key, value);
          }
          for (const [index, target] of targets.slice(0, count).entries()) {
            const tile = root.ownerDocument.createElementNS(SVG_NS, "svg");
            tile.setAttribute("viewBox", target.box);
            tile.setAttribute("x", String((index % cols) * cell + 4));
            tile.setAttribute("y", String(Math.floor(index / cols) * cell + 4));
            tile.setAttribute("width", "24");
            tile.setAttribute("height", "24");
            const use = root.ownerDocument.createElementNS(SVG_NS, "use");
            use.setAttribute("href", `#${target.id}`);
            if (target.symbol) {
              use.setAttribute("width", "100%");
              use.setAttribute("height", "100%");
            }
            tile.append(use);
            grid.append(tile);
          }
          if (!resolveReferences(grid, local, local).ok) return null;
          const output = new XMLSerializer().serializeToString(grid);
          const parsed = parseSvgXml(output);
          if (auditSvgTree(parsed.root).length) return null;
          return { source: output, count };
        } catch {
          return null;
        }
      },
    };
  } catch {
    return null;
  }
}
