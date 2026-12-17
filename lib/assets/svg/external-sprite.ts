import { parseSvgXml } from "./parse";
import { prepareSvgPipelineFromSource } from "./preview";
import {
  auditSvgTree,
  isSafeFragmentReference,
  verifyReferenceGraph,
} from "./security";
import { stripControlChars } from "./styles";
import {
  applyNodeStyles,
  applyViewport,
  collectIds,
  measuredViewBox,
  validViewBox,
  viewport,
} from "./tree-helpers";
import {
  SVG_BUDGETS,
  SVG_NS,
  type SvgDependencyStatus,
  type SvgDiagnostic,
  type SvgExternalDependencyRef,
  type SvgHint,
  type SvgPipelineResult,
  SvgStageError,
  XLINK_NS,
} from "./types";

const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|file|blob)\s*:/i;
const VALID_FRAGMENT_RE = /^[\w.-]{1,128}$/;

export type ParsedUseHref =
  | { kind: "local"; fragmentId: string }
  | { kind: "same_document"; fragmentId: string; rawHref: string }
  | {
      kind: "external";
      canonicalUrl: string;
      fragmentId: string;
      rawHref: string;
    }
  | { kind: "unsupported"; reason: string }
  | { kind: "unsafe"; reason: string };

export function parseExternalUseHref(
  rawValue: string,
  baseUri: string | undefined,
  documentUrl?: string | null,
): ParsedUseHref {
  const trimmed = rawValue.trim();
  if (!trimmed) return { kind: "unsupported", reason: "empty_href" };
  const cleaned = stripControlChars(trimmed);
  if (cleaned !== trimmed || trimmed.includes("\\")) {
    return { kind: "unsafe", reason: "unsafe_href_characters" };
  }
  if (trimmed.startsWith("#")) {
    const fragmentId = trimmed.slice(1);
    return VALID_FRAGMENT_RE.test(fragmentId)
      ? { kind: "local", fragmentId }
      : { kind: "unsupported", reason: "invalid_fragment" };
  }
  if (DANGEROUS_SCHEME_RE.test(trimmed)) {
    return { kind: "unsafe", reason: "unsafe_href_scheme" };
  }
  if (!baseUri) {
    return { kind: "unsupported", reason: "missing_base_uri" };
  }
  if (trimmed.length > 8192) {
    return { kind: "unsupported", reason: "href_too_long" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUri);
  } catch {
    return { kind: "unsafe", reason: "invalid_href_url" };
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.href.length > 8192
  ) {
    return { kind: "unsafe", reason: "unsafe_href_url" };
  }
  const hash = parsed.hash;
  parsed.hash = "";
  const canonicalUrl = parsed.href;
  if (!hash || hash === "#") {
    return { kind: "unsupported", reason: "missing_fragment" };
  }
  const fragmentId = hash.slice(1);
  if (!VALID_FRAGMENT_RE.test(fragmentId)) {
    return { kind: "unsupported", reason: "invalid_fragment" };
  }
  if (documentUrl && canonicalUrl === documentUrl) {
    return { kind: "same_document", fragmentId, rawHref: trimmed };
  }
  return { kind: "external", canonicalUrl, fragmentId, rawHref: trimmed };
}

export interface SvgExternalAnalysis {
  kind:
    | "none"
    | "external_sprite_consumer"
    | "unsupported_external"
    | "security_violation";
  refs: SvgExternalDependencyRef[];
  sameDocRefs: string[];
  violations: string[];
  reason?: string;
}

function getHrefAttributes(element: Element): Attr[] {
  const attrs: Attr[] = [];
  for (const attr of element.attributes) {
    const local = attr.localName.toLowerCase();
    const qname = attr.name.toLowerCase();
    if (local === "href" || qname === "xlink:href") {
      attrs.push(attr);
    }
  }
  return attrs;
}

/**
 * Inspect an already-parsed SVG root to separate legitimate external HTTP(S)
 * sprite `<use>` references from genuine security violations and unsupported
 * external dependencies. Never downgrades genuine security violations.
 */
export function analyzeExternalSvgDependencies(
  root: Element,
  baseUri: string | undefined,
  documentUrl?: string | null,
): SvgExternalAnalysis {
  const violations = auditSvgTree(root);
  if (violations.length === 0) {
    return { kind: "none", refs: [], sameDocRefs: [], violations: [] };
  }
  // Any security violation other than external_or_unsafe_href is a genuine
  // security issue (e.g. script, event handler, foreignObject, unsafe CSS,
  // unsafe_image_reference, xml:base, cyclic_reference).
  const nonHrefViolations = violations.filter(
    (v) => v !== "external_or_unsafe_href",
  );
  if (nonHrefViolations.length > 0) {
    return {
      kind: "security_violation",
      refs: [],
      sameDocRefs: [],
      violations,
      ...(nonHrefViolations[0] ? { reason: nonHrefViolations[0] } : {}),
    };
  }

  const refs: SvgExternalDependencyRef[] = [];
  const seenRefs = new Set<string>();
  const sameDocRefs: string[] = [];
  let hasUnsupported = false;
  let unsupportedReason: string | undefined;

  for (const el of [root, ...root.querySelectorAll("*")]) {
    const tag = el.localName;
    for (const attr of el.attributes) {
      const local = attr.localName.toLowerCase();
      const qname = attr.name.toLowerCase();
      if (
        local !== "href" &&
        qname !== "xlink:href" &&
        local !== "src" &&
        local !== "action" &&
        local !== "formaction" &&
        local !== "data" &&
        local !== "poster"
      ) {
        continue;
      }
      const val = attr.value.trim();
      if (!val || isSafeFragmentReference(val)) continue;
      if (tag !== "use" || (local !== "href" && qname !== "xlink:href")) {
        return {
          kind: "security_violation",
          refs: [],
          sameDocRefs: [],
          violations,
          reason: "external_or_unsafe_href",
        };
      }
      const parsed = parseExternalUseHref(val, baseUri, documentUrl);
      if (parsed.kind === "unsafe") {
        return {
          kind: "security_violation",
          refs: [],
          sameDocRefs: [],
          violations,
          reason: parsed.reason,
        };
      }
      if (parsed.kind === "unsupported") {
        hasUnsupported = true;
        unsupportedReason ??= parsed.reason;
        continue;
      }
      if (parsed.kind === "same_document") {
        sameDocRefs.push(parsed.fragmentId);
        continue;
      }
      if (parsed.kind === "external") {
        const key = `${parsed.canonicalUrl}#${parsed.fragmentId}`;
        if (!seenRefs.has(key)) {
          seenRefs.add(key);
          refs.push({
            canonicalUrl: parsed.canonicalUrl,
            fragmentId: parsed.fragmentId,
            rawHref: parsed.rawHref,
          });
        }
      }
    }
  }

  if (hasUnsupported) {
    return {
      kind: "unsupported_external",
      refs: [],
      sameDocRefs: [],
      violations,
      reason: unsupportedReason ?? "unsupported_external_dependency",
    };
  }
  if (refs.length > 0 || sameDocRefs.length > 0) {
    return {
      kind: "external_sprite_consumer",
      refs,
      sameDocRefs,
      violations,
    };
  }
  return {
    kind: "security_violation",
    refs: [],
    sameDocRefs: [],
    violations,
    reason: violations[0] ?? "external_or_unsafe_href",
  };
}

export interface PreparedSpriteDocument {
  url: string;
  source: string;
  root: Element;
  /** First-in-document-order element per ID; top-level symbols/defs preferred. */
  targets: Map<string, Element>;
  /** Safe stylesheet blocks declared directly in the sprite root/defs. */
  styles: string[];
  rootViewBox: string | null;
}

/**
 * Parse and security-audit a fetched external sprite SVG once before extracting
 * any symbols. Rejects invalid XML, DTD/XXE, cycles, scripts, event handlers,
 * and external references inside the sprite itself.
 */
export function prepareSpriteDocument(
  url: string,
  source: string,
): PreparedSpriteDocument {
  const { root } = parseSvgXml(source);
  const refIssue = verifyReferenceGraph(root);
  if (refIssue) {
    throw new SvgStageError(
      "svgUnsupported",
      "security_validation",
      "export_restricted",
      refIssue,
    );
  }
  const violations = auditSvgTree(root);
  if (violations.length > 0) {
    throw new SvgStageError(
      "exportRestricted",
      "security_validation",
      "export_restricted",
      violations[0] ?? "unsafe_sprite_source",
    );
  }
  const targets = new Map<string, Element>();
  // Prefer direct symbol / defs / top-level group targets first so an internal
  // helper ID inside another symbol never shadows a top-level symbol ID.
  for (const el of root.querySelectorAll(
    "symbol[id], defs > [id], svg > g[id]",
  )) {
    const id = el.getAttribute("id");
    if (id && VALID_FRAGMENT_RE.test(id) && !targets.has(id)) {
      targets.set(id, el);
    }
  }
  for (const el of root.querySelectorAll("[id]")) {
    const id = el.getAttribute("id");
    if (id && VALID_FRAGMENT_RE.test(id) && !targets.has(id)) {
      targets.set(id, el);
    }
  }
  const styles: string[] = [];
  for (const styleEl of root.querySelectorAll("style")) {
    const css = styleEl.textContent?.trim();
    if (css) styles.push(css);
  }
  return {
    url,
    source,
    root,
    targets,
    styles,
    rootViewBox: viewport(root),
  };
}

class SpriteResolutionError extends Error {
  readonly dependencyStatus: SvgDependencyStatus;
  readonly diagnostic: SvgDiagnostic;

  constructor(
    dependencyStatus: SvgDependencyStatus,
    stage: SvgDiagnostic["stage"],
    status: SvgDiagnostic["status"],
    reason: string,
  ) {
    super(reason);
    this.dependencyStatus = dependencyStatus;
    this.diagnostic = { stage, status, reason };
  }
}

export type ExternalSpriteReconstructResult =
  | {
      ok: true;
      pipeline: SvgPipelineResult;
      code: string;
      original: string;
      hasReconstructedAnimation: boolean;
      fragments: string[];
    }
  | {
      ok: false;
      dependencyStatus: SvgDependencyStatus;
      diagnostic: SvgDiagnostic;
    };

function countSubtreeElements(element: Element): number {
  return 1 + element.querySelectorAll("*").length;
}

function setNormalizedUseHref(element: Element, localId: string) {
  element.removeAttribute("href");
  element.removeAttribute("xlink:href");
  element.removeAttributeNS(XLINK_NS, "href");
  element.setAttribute("href", `#${localId}`);
}

export function reconstructExternalSpriteConsumer(options: {
  source: string;
  hint?: SvgHint;
  baseUri: string | undefined;
  documentUrl?: string | null;
  sameDocIds?: ReadonlyMap<string, Element | null>;
  sprites: ReadonlyMap<string, PreparedSpriteDocument>;
}): ExternalSpriteReconstructResult {
  const { source, baseUri, documentUrl, sameDocIds, sprites } = options;
  const hint = options.hint ?? {};

  let root: Element;
  try {
    root = parseSvgXml(source).root;
  } catch (error) {
    if (error instanceof SvgStageError) {
      const depStatus: SvgDependencyStatus =
        error.diagnostic.status === "size_limit_exceeded"
          ? "resource_budget_exceeded"
          : error.diagnostic.stage === "security_validation"
            ? "unsafe_payload"
            : "invalid_svg";
      return {
        ok: false,
        dependencyStatus: depStatus,
        diagnostic: error.diagnostic,
      };
    }
    return {
      ok: false,
      dependencyStatus: "invalid_svg",
      diagnostic: {
        stage: "xml_parsing",
        status: "invalid_svg",
        reason: "xml_parsererror",
      },
    };
  }

  const analysis = analyzeExternalSvgDependencies(root, baseUri, documentUrl);
  if (analysis.kind === "security_violation") {
    return {
      ok: false,
      dependencyStatus: "unsafe_payload",
      diagnostic: {
        stage: "security_validation",
        status: "export_restricted",
        reason: analysis.reason ?? "external_or_unsafe_href",
      },
    };
  }
  if (analysis.kind === "unsupported_external") {
    return {
      ok: false,
      dependencyStatus: "unsupported_external_dependency",
      diagnostic: {
        stage: "reconstruction",
        status: "rendering_failed",
        reason: "unsupported_external_dependency",
      },
    };
  }

  const clone = root.cloneNode(true) as Element;
  const { animationReconstructed } = applyNodeStyles(
    clone,
    hint.nodes ?? [],
    hint,
  );

  const consumerIds = new Set<string>(collectIds(clone).keys());
  const perSpriteAllocated = new Map<string, Map<string, string>>();
  const sameDocAllocated = new Map<string, string>();
  const visiting = new Set<string>();
  const counter = { value: 0 };
  let totalElements = countSubtreeElements(clone);
  let totalExpansionSteps = 0;
  let defs: Element | undefined;
  let inheritedSymbolViewBox: string | null = null;
  let inheritedSpriteViewBox: string | null = null;
  const usedSpriteUrls = new Set<string>();
  const fragments: string[] = [];

  function ensureDefs(): Element {
    if (!defs) {
      defs = clone.ownerDocument.createElementNS(SVG_NS, "defs");
      clone.prepend(defs);
    }
    return defs;
  }

  function allocateUniqueId(preferred: string): string {
    if (!consumerIds.has(preferred)) {
      consumerIds.add(preferred);
      return preferred;
    }
    let next = `${preferred}__s${++counter.value}`;
    while (consumerIds.has(next)) {
      next = `${preferred}__s${++counter.value}`;
    }
    consumerIds.add(next);
    return next;
  }

  function importNodeWithDependencies(
    sourceKey: string,
    targetId: string,
    lookup: (id: string) => Element | null | undefined,
    allocatedMap: Map<string, string>,
    spriteBaseUrl: string | undefined,
    depth: number,
  ): string {
    if (depth > SVG_BUDGETS.maxRefDepth) {
      throw new SpriteResolutionError(
        "resource_budget_exceeded",
        "reconstruction",
        "size_limit_exceeded",
        "resource_budget_exceeded",
      );
    }
    if (++totalExpansionSteps > SVG_BUDGETS.maxRefExpansion) {
      throw new SpriteResolutionError(
        "resource_budget_exceeded",
        "reconstruction",
        "size_limit_exceeded",
        "resource_budget_exceeded",
      );
    }
    const visitKey = `${sourceKey}#${targetId}`;
    if (visiting.has(visitKey)) {
      throw new SpriteResolutionError(
        "unsafe_payload",
        "security_validation",
        "export_restricted",
        "cyclic_reference",
      );
    }
    const existing = allocatedMap.get(targetId);
    if (existing) return existing;

    const target = lookup(targetId);
    if (!target || target.localName === "svg") {
      throw new SpriteResolutionError(
        "missing_symbol",
        "reconstruction",
        "rendering_failed",
        "missing_symbol",
      );
    }

    const subtreeSize = countSubtreeElements(target);
    if (totalElements + subtreeSize > SVG_BUDGETS.maxElements) {
      throw new SpriteResolutionError(
        "resource_budget_exceeded",
        "reconstruction",
        "size_limit_exceeded",
        "resource_budget_exceeded",
      );
    }
    totalElements += subtreeSize;

    const clonedTarget = target.cloneNode(true) as Element;
    const localId = allocateUniqueId(targetId);
    clonedTarget.setAttribute("id", localId);
    allocatedMap.set(targetId, localId);

    // Rename any internal IDs inside the cloned subtree that collide with
    // already allocated consumer IDs. Internal references bind to these first.
    const internalIds = new Map<string, string>();
    for (const descendant of clonedTarget.querySelectorAll("[id]")) {
      const innerId = descendant.getAttribute("id");
      if (!innerId || !VALID_FRAGMENT_RE.test(innerId)) continue;
      const nextInnerId = allocateUniqueId(innerId);
      if (nextInnerId !== innerId) {
        descendant.setAttribute("id", nextInnerId);
      }
      if (!internalIds.has(innerId)) {
        internalIds.set(innerId, nextInnerId);
      }
    }

    visiting.add(visitKey);
    try {
      for (const node of [
        clonedTarget,
        ...clonedTarget.querySelectorAll("*"),
      ]) {
        for (const attr of [...node.attributes]) {
          const local = attr.localName.toLowerCase();
          const qname = attr.name.toLowerCase();
          if (local === "href" || qname === "xlink:href") {
            const val = attr.value.trim();
            if (!val) continue;
            if (val.startsWith("#")) {
              const refId = val.slice(1);
              if (!VALID_FRAGMENT_RE.test(refId)) {
                throw new SpriteResolutionError(
                  "unsupported_external_dependency",
                  "reconstruction",
                  "rendering_failed",
                  "unsupported_external_dependency",
                );
              }
              const resolvedId =
                internalIds.get(refId) ??
                importNodeWithDependencies(
                  sourceKey,
                  refId,
                  lookup,
                  allocatedMap,
                  spriteBaseUrl,
                  depth + 1,
                );
              if (node.localName === "use") {
                setNormalizedUseHref(node, resolvedId);
              } else {
                node.setAttribute(attr.name, `#${resolvedId}`);
              }
            } else if (node.localName === "use" && spriteBaseUrl) {
              const nested = parseExternalUseHref(
                val,
                spriteBaseUrl,
                documentUrl,
              );
              if (nested.kind === "external") {
                const resolvedId = importFromSprite(
                  nested.canonicalUrl,
                  nested.fragmentId,
                  depth + 1,
                );
                setNormalizedUseHref(node, resolvedId);
              } else if (nested.kind === "unsafe") {
                throw new SpriteResolutionError(
                  "unsafe_payload",
                  "security_validation",
                  "export_restricted",
                  nested.reason,
                );
              } else {
                throw new SpriteResolutionError(
                  "unsupported_external_dependency",
                  "reconstruction",
                  "rendering_failed",
                  "unsupported_external_dependency",
                );
              }
            }
            continue;
          }
          if (attr.value.includes("url(")) {
            const updated = attr.value.replace(
              /url\(\s*(['"]?)#([\w.-]+)\1\s*\)/gi,
              (_full, quote: string, refId: string) => {
                const resolvedId =
                  internalIds.get(refId) ??
                  importNodeWithDependencies(
                    sourceKey,
                    refId,
                    lookup,
                    allocatedMap,
                    spriteBaseUrl,
                    depth + 1,
                  );
                return `url(${quote}#${resolvedId}${quote})`;
              },
            );
            if (updated !== attr.value) {
              node.setAttribute(attr.name, updated);
            }
          }
        }
      }
    } finally {
      visiting.delete(visitKey);
    }

    ensureDefs().append(clonedTarget);
    return localId;
  }

  function importFromSprite(
    spriteUrl: string,
    fragmentId: string,
    depth: number,
  ): string {
    const sprite = sprites.get(spriteUrl);
    if (!sprite) {
      throw new SpriteResolutionError(
        "source_unavailable",
        "reconstruction",
        "source_unavailable",
        "sprite_source_unavailable",
      );
    }
    usedSpriteUrls.add(spriteUrl);
    let allocated = perSpriteAllocated.get(spriteUrl);
    if (!allocated) {
      allocated = new Map<string, string>();
      perSpriteAllocated.set(spriteUrl, allocated);
    }
    const target = sprite.targets.get(fragmentId);
    if (target) {
      if (!inheritedSymbolViewBox) {
        inheritedSymbolViewBox = validViewBox(target.getAttribute("viewBox"));
      }
      if (!inheritedSpriteViewBox && sprite.rootViewBox) {
        inheritedSpriteViewBox = sprite.rootViewBox;
      }
    }
    return importNodeWithDependencies(
      spriteUrl,
      fragmentId,
      (id) => sprite.targets.get(id),
      allocated,
      spriteUrl,
      depth,
    );
  }

  try {
    const consumerUses = [...clone.querySelectorAll("use")];
    for (const useEl of consumerUses) {
      const hrefAttrs = getHrefAttributes(useEl);
      const rawHref =
        useEl.getAttribute("href") ??
        useEl.getAttributeNS(XLINK_NS, "href") ??
        useEl.getAttribute("xlink:href") ??
        "";
      if (!rawHref.trim() || hrefAttrs.length === 0) continue;
      const parsed = parseExternalUseHref(rawHref, baseUri, documentUrl);
      if (parsed.kind === "external") {
        const localId = importFromSprite(
          parsed.canonicalUrl,
          parsed.fragmentId,
          1,
        );
        setNormalizedUseHref(useEl, localId);
        fragments.push(parsed.fragmentId);
      } else if (parsed.kind === "same_document") {
        setNormalizedUseHref(useEl, parsed.fragmentId);
      } else if (parsed.kind === "unsafe") {
        throw new SpriteResolutionError(
          "unsafe_payload",
          "security_validation",
          "export_restricted",
          parsed.reason,
        );
      } else if (parsed.kind === "unsupported") {
        throw new SpriteResolutionError(
          "unsupported_external_dependency",
          "reconstruction",
          "rendering_failed",
          "unsupported_external_dependency",
        );
      }
    }

    // Resolve any remaining local/same-document references in consumer elements.
    if (sameDocIds && sameDocIds.size > 0) {
      const localMap = collectIds(clone);
      for (const node of [clone, ...clone.querySelectorAll("*")]) {
        for (const attr of [...node.attributes]) {
          const local = attr.localName.toLowerCase();
          const qname = attr.name.toLowerCase();
          if (
            (local === "href" || qname === "xlink:href") &&
            attr.value.trim().startsWith("#")
          ) {
            const refId = attr.value.trim().slice(1);
            if (!localMap.has(refId) && sameDocIds.has(refId)) {
              const resolvedId = importNodeWithDependencies(
                "same-document",
                refId,
                (id) => sameDocIds.get(id),
                sameDocAllocated,
                undefined,
                1,
              );
              if (node.localName === "use") {
                setNormalizedUseHref(node, resolvedId);
              } else {
                node.setAttribute(attr.name, `#${resolvedId}`);
              }
              localMap.set(
                resolvedId,
                clone.querySelector(`[id="${resolvedId}"]`),
              );
            }
          } else if (attr.value.includes("url(")) {
            const updated = attr.value.replace(
              /url\(\s*(['"]?)#([\w.-]+)\1\s*\)/gi,
              (full, quote: string, refId: string) => {
                if (localMap.has(refId) || !sameDocIds.has(refId)) return full;
                const resolvedId = importNodeWithDependencies(
                  "same-document",
                  refId,
                  (id) => sameDocIds.get(id),
                  sameDocAllocated,
                  undefined,
                  1,
                );
                return `url(${quote}#${resolvedId}${quote})`;
              },
            );
            if (updated !== attr.value) node.setAttribute(attr.name, updated);
          }
        }
      }
    }

    // Import safe sprite-level stylesheets if any imported element uses classes.
    if (defs?.querySelector("[class]")) {
      let styleChars = 0;
      for (const spriteUrl of usedSpriteUrls) {
        const sprite = sprites.get(spriteUrl);
        const allocated = perSpriteAllocated.get(spriteUrl);
        if (!sprite?.styles.length) continue;
        for (const css of sprite.styles) {
          const rewritten = allocated
            ? css.replace(
                /url\(\s*(['"]?)#([\w.-]+)\1\s*\)/gi,
                (full, quote: string, refId: string) => {
                  const mapped = allocated.get(refId);
                  return mapped ? `url(${quote}#${mapped}${quote})` : full;
                },
              )
            : css;
          if (styleChars + rewritten.length > SVG_BUDGETS.maxStyleLength) {
            throw new SpriteResolutionError(
              "resource_budget_exceeded",
              "reconstruction",
              "size_limit_exceeded",
              "resource_budget_exceeded",
            );
          }
          styleChars += rewritten.length;
          const styleEl = clone.ownerDocument.createElementNS(SVG_NS, "style");
          styleEl.textContent = rewritten;
          ensureDefs().append(styleEl);
        }
      }
    }

    const box =
      viewport(clone) ??
      inheritedSymbolViewBox ??
      inheritedSpriteViewBox ??
      measuredViewBox(hint) ??
      "0 0 24 24";
    applyViewport(clone, box, hint);

    // Ensure currentColor inside imported symbols or <use> inherits page color.
    let serialized = new XMLSerializer().serializeToString(clone);
    if (
      hint.color &&
      !clone.hasAttribute("color") &&
      /currentColor/i.test(serialized)
    ) {
      clone.setAttribute("color", hint.color);
      serialized = new XMLSerializer().serializeToString(clone);
    }

    const serializedBytes = new TextEncoder().encode(serialized).length;
    if (serializedBytes > SVG_BUDGETS.maxInlineBytes) {
      throw new SpriteResolutionError(
        "resource_budget_exceeded",
        "reconstruction",
        "size_limit_exceeded",
        "resource_budget_exceeded",
      );
    }

    // Mandatory post-reconstruction security revalidation through the existing
    // SVG pipeline. Original consumer source is preserved separately.
    const pipeline = prepareSvgPipelineFromSource(serialized, undefined, {
      original: source,
      hasReconstructedAnimation: animationReconstructed,
    });
    if (
      !pipeline.exportDecision.allowed ||
      pipeline.exportDecision.mode !== "original" ||
      pipeline.diagnostic
    ) {
      throw new SpriteResolutionError(
        "unsafe_payload",
        "security_validation",
        "export_restricted",
        pipeline.exportDecision.reason ?? "reconstruction_policy_failed",
      );
    }

    return {
      ok: true,
      pipeline,
      code: serialized,
      original: source,
      hasReconstructedAnimation: animationReconstructed,
      fragments: [...new Set(fragments)],
    };
  } catch (error) {
    if (error instanceof SpriteResolutionError) {
      return {
        ok: false,
        dependencyStatus: error.dependencyStatus,
        diagnostic: error.diagnostic,
      };
    }
    if (error instanceof SvgStageError) {
      const depStatus: SvgDependencyStatus =
        error.diagnostic.status === "size_limit_exceeded"
          ? "resource_budget_exceeded"
          : error.diagnostic.stage === "security_validation"
            ? "unsafe_payload"
            : "invalid_svg";
      return {
        ok: false,
        dependencyStatus: depStatus,
        diagnostic: error.diagnostic,
      };
    }
    return {
      ok: false,
      dependencyStatus: "invalid_svg",
      diagnostic: {
        stage: "reconstruction",
        status: "rendering_failed",
        reason: "reconstruction_failed",
      },
    };
  }
}
