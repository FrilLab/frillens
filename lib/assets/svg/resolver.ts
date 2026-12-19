import {
  analyzeExternalSvgDependencies,
  parseExternalUseHref,
} from "./external-sprite";
import { parseSvgXml } from "./parse";
import { auditSvgTree, verifyReferenceGraph } from "./security";
import {
  applyNodeStyles,
  applyViewport,
  collectIds,
  extractLocalRefs,
  measuredViewBox,
  parseSvgHint,
  renameIdsInSubtree,
  validViewBox,
  viewport,
} from "./tree-helpers";
import {
  type ResolvedSvg,
  SVG_BUDGETS,
  SVG_NS,
  type SvgDiagnostic,
  type SvgHint,
  XLINK_NS,
} from "./types";

export { measuredViewBox, parseSvgHint, validViewBox };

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

function externalConsumerDedupKey(code: string, hint: SvgHint): string {
  return JSON.stringify([
    code,
    hint.baseUri ?? "",
    hint.color ?? "",
    hint.fill ?? "",
    hint.stroke ?? "",
    hint.bounds ?? null,
    hint.nodes ?? null,
  ]);
}

export interface ResolveInlineSvgsOptions {
  baseUri?: string;
  documentUrl?: string | null;
  ambiguousIds?: readonly string[];
}

// Preserve original source separately. Use reconstruction only when the original
// SVG is not independently renderable or depends on the inspected document.
export function resolveInlineSvgs(
  sources: string[],
  hints: SvgHint[] = [],
  options: ResolveInlineSvgsOptions = {},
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

  function add(entry: ResolvedSvg, dedupKey = entry.code) {
    if (results.length >= SVG_BUDGETS.maxInlineResults || seen.has(dedupKey)) {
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
    seen.add(dedupKey);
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
  for (const id of options.ambiguousIds ?? []) {
    if (/^[\w.-]{1,128}$/.test(id)) global.set(id, null);
  }

  for (const { code, root, local, hint } of parsed) {
    if (results.length >= SVG_BUDGETS.maxInlineResults) break;

    if (!isDefinitionOnlySprite(root)) {
      const effectiveBaseUri = hint.baseUri ?? options.baseUri;
      const externalAnalysis = analyzeExternalSvgDependencies(
        root,
        effectiveBaseUri,
        options.documentUrl,
      );

      if (
        externalAnalysis.kind === "external_sprite_consumer" &&
        externalAnalysis.refs.length > 0
      ) {
        const effectiveHint: SvgHint = effectiveBaseUri
          ? { ...hint, baseUri: effectiveBaseUri }
          : hint;
        add(
          {
            code,
            original: code,
            reconstructed: false,
            dependencyStatus: "awaiting_dependency",
            externalRefs: externalAnalysis.refs,
            hint: effectiveHint,
          },
          externalConsumerDedupKey(code, effectiveHint),
        );
        continue;
      }

      if (externalAnalysis.kind === "unsupported_external") {
        add({
          code,
          original: code,
          reconstructed: false,
          dependencyStatus: "unsupported_external_dependency",
          diagnostic: diagnosticFailure("unsupported_external_dependency"),
        });
        continue;
      }

      if (
        externalAnalysis.kind === "security_violation" &&
        !externalAnalysis.violations.every(
          (v) =>
            v === "cyclic_reference" || v === "reference_expansion_exceeded",
        )
      ) {
        // Never relabel genuine security violations as harmless dependency
        // failures; let the security pipeline classify and restrict them.
        add({ code, reconstructed: false });
        continue;
      }

      // Standalone inline SVGs keep their exact original markup untouched.
      if (
        externalAnalysis.kind === "none" &&
        isStandaloneSvg(root, local, hint)
      ) {
        add({ code, reconstructed: false });
        continue;
      }

      const clone = root.cloneNode(true) as Element;
      // Rewrite any same-document URL <use> references (e.g. /page#sym) to #sym.
      let sameDocUrlRewritten = false;
      if (externalAnalysis.sameDocRefs.length > 0 && effectiveBaseUri) {
        for (const useEl of clone.querySelectorAll("use")) {
          const rawHref =
            useEl.getAttribute("href") ??
            useEl.getAttributeNS(XLINK_NS, "href") ??
            useEl.getAttribute("xlink:href") ??
            "";
          if (!rawHref.trim() || rawHref.trim().startsWith("#")) continue;
          const parsedHref = parseExternalUseHref(
            rawHref,
            effectiveBaseUri,
            options.documentUrl,
          );
          if (parsedHref.kind === "same_document") {
            useEl.removeAttribute("href");
            useEl.removeAttribute("xlink:href");
            useEl.removeAttributeNS(XLINK_NS, "href");
            useEl.setAttribute("href", `#${parsedHref.fragmentId}`);
            sameDocUrlRewritten = true;
          }
        }
      }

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
        const reason =
          refOutcome.reason === "missing_reference"
            ? "missing_symbol"
            : (refOutcome.reason ?? "reference_failed");
        add({
          code,
          original: code,
          reconstructed: false,
          ...(reason === "missing_symbol"
            ? { dependencyStatus: "missing_symbol" as const }
            : {}),
          diagnostic: diagnosticFailure(reason),
        });
        continue;
      }

      if (
        !styleChanged &&
        !viewportChanged &&
        !refOutcome.changed &&
        !sameDocUrlRewritten
      ) {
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

/** Collect same-document SVG element IDs from inline SVG sources. */
export function collectInlineSvgGlobalIds(
  sources: readonly string[],
): Map<string, Element | null> {
  const global = new Map<string, Element | null>();
  for (const code of sources.slice(0, SVG_BUDGETS.maxInlineResults)) {
    try {
      const { root } = parseSvgXml(code);
      for (const [id, value] of collectIds(root)) {
        global.set(id, global.has(id) ? null : value);
      }
    } catch {}
  }
  return global;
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
