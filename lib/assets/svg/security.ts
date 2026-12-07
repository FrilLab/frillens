import createDOMPurify from "dompurify";
import { matchesRasterSignature } from "../signatures";
import { validateAnimationElement } from "./animation";
import { parseSvgXml } from "./parse";
import {
  type CssSanitizeResult,
  sanitizeSvgInlineStyle,
  sanitizeSvgStylesheet,
  stripControlChars,
} from "./styles";
import {
  SVG_BUDGETS,
  SVG_NS,
  type SvgExportDecision,
  type SvgSanitizationReport,
  SvgStageError,
  XLINK_NS,
  XML_NS,
} from "./types";

const FORBIDDEN_ELEMENTS = new Set([
  "script",
  "foreignObject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "link",
  "meta",
  "base",
  "handler",
  "listener",
  "frame",
  "frameset",
  "applet",
]);

const ANIMATION_ELEMENTS = new Set([
  "animate",
  "animateTransform",
  "animateMotion",
  "set",
  "mpath",
]);

const ALLOWED_SVG_ADD_TAGS = [
  "use",
  "animate",
  "animateTransform",
  "animateMotion",
  "set",
];

const ALLOWED_SVG_ADD_ATTR = [
  "attributeName",
  "attributeType",
  "values",
  "keyTimes",
  "keySplines",
  "keyPoints",
  "dur",
  "repeatCount",
  "repeatDur",
  "calcMode",
  "from",
  "to",
  "by",
  "begin",
  "end",
  "fill",
  "type",
  "additive",
  "accumulate",
  "path",
  "rotate",
  "aria-labelledby",
  "aria-describedby",
  "aria-label",
  "aria-hidden",
  "role",
  "mask-type",
  "color-interpolation-filters",
  "isolation",
  "mix-blend-mode",
  "fr",
  "enable-background",
  "xml:space",
  "xml:lang",
  "xmlns:xlink",
];

const SAFE_RASTER_MIME_MAP = {
  png: "png",
  jpeg: "jpeg",
  jpg: "jpeg",
  webp: "webp",
  gif: "gif",
  avif: "avif",
} as const;

export function isSafeEmbeddedRasterDataUrl(rawUrl: string): boolean {
  const value = rawUrl.trim();
  if (
    !value.startsWith("data:") ||
    value.length > SVG_BUDGETS.maxEmbeddedImageBytes
  ) {
    return false;
  }
  const match =
    /^data:image\/(png|jpeg|jpg|webp|gif|avif)(?:;charset=[^;,]+)?;base64,([a-z0-9+/=\s]+)$/i.exec(
      value,
    );
  if (!match) return false;
  const kind = match[1]?.toLowerCase() as keyof typeof SAFE_RASTER_MIME_MAP;
  const format = SAFE_RASTER_MIME_MAP[kind];
  const payload = (match[2] ?? "").replace(/\s+/g, "");
  if (!format || !payload) return false;
  try {
    const binary = atob(payload);
    if (
      binary.length === 0 ||
      binary.length > SVG_BUDGETS.maxEmbeddedImageBytes
    ) {
      return false;
    }
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return matchesRasterSignature(bytes, format);
  } catch {
    return false;
  }
}

export function isSafeFragmentReference(value: string): boolean {
  return /^#[\w.-]+$/.test(value.trim());
}

export function isSafeAttributeUrlList(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (
    /javascript\s*:|vbscript\s*:|data\s*:/i.test(stripControlChars(trimmed)) ||
    trimmed.includes("\\")
  ) {
    return false;
  }
  if (/url\s*\(/i.test(trimmed)) {
    const matches = [...trimmed.matchAll(/url\(([^)]*)\)/gi)];
    return (
      matches.length > 0 &&
      matches.every((m) => /^\s*['"]?#[\w.-]+['"]?\s*$/.test(m[1] ?? ""))
    );
  }
  return true;
}

function collectLocalIds(root: Element): Map<string, Element> {
  const map = new Map<string, Element>();
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const el = stack.pop();
    if (!el) break;
    const id = el.getAttribute("id");
    if (id && !map.has(id)) map.set(id, el);
    for (let i = el.children.length - 1; i >= 0; i--) {
      const child = el.children[i];
      if (child) stack.push(child);
    }
  }
  return map;
}

function extractElementLocalRefs(element: Element): string[] {
  const refs: string[] = [];
  for (const attr of element.attributes) {
    const name = attr.localName.toLowerCase();
    if (
      (name === "href" || name === "xlink:href") &&
      attr.value.trim().startsWith("#")
    ) {
      refs.push(attr.value.trim().slice(1));
    }
    if (/url\s*\(/i.test(attr.value)) {
      for (const match of attr.value.matchAll(
        /url\(\s*['"]?#([\w.-]+)['"]?\s*\)/gi,
      )) {
        if (match[1]) refs.push(match[1]);
      }
    }
  }
  return refs;
}

export function verifyReferenceGraph(root: Element): string | null {
  const idMap = collectLocalIds(root);
  const visiting = new Set<Element>();
  const costs = new Map<Element, number>();
  let totalVisited = 0;

  function visit(el: Element, depth: number): number {
    if (depth > SVG_BUDGETS.maxRefDepth) return -1;
    if (visiting.has(el)) return -2; // cycle
    const cached = costs.get(el);
    if (cached !== undefined) return cached;
    totalVisited += 1;
    if (totalVisited > SVG_BUDGETS.maxRefExpansion) return -1;

    visiting.add(el);
    let cost = 1;
    for (const refId of extractElementLocalRefs(el)) {
      const target = idMap.get(refId);
      if (target) {
        const sub = visit(target, depth + 1);
        if (sub < 0) return sub;
        cost += sub;
        if (cost > SVG_BUDGETS.maxRefExpansion) return -1;
      }
    }
    for (const child of el.children) {
      const sub = visit(child, depth + 1);
      if (sub < 0) return sub;
      cost += sub;
      if (cost > SVG_BUDGETS.maxRefExpansion) return -1;
    }
    visiting.delete(el);
    costs.set(el, cost);
    return cost;
  }

  const outcome = visit(root, 0);
  if (outcome === -2) return "cyclic_reference";
  if (outcome === -1) return "reference_expansion_exceeded";
  return null;
}

export function auditSvgTree(root: Element): string[] {
  const violations: string[] = [];
  const stack: Array<{ el: Element; inMetadata: boolean }> = [
    { el: root, inMetadata: false },
  ];

  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) break;
    const { el, inMetadata } = item;
    const tag = el.localName;
    const insideMetadata = inMetadata || tag === "metadata";

    if (FORBIDDEN_ELEMENTS.has(tag)) {
      violations.push(`forbidden_element_${tag}`);
      continue;
    }

    if (el.namespaceURI !== SVG_NS) {
      violations.push(insideMetadata ? "non_svg_metadata" : "unsafe_namespace");
      continue;
    }

    if (tag === "style") {
      const cssCheck = sanitizeSvgStylesheet(el.textContent ?? "");
      if (!cssCheck.safe) {
        violations.push(...cssCheck.violations);
      }
    }

    if (ANIMATION_ELEMENTS.has(tag)) {
      const animCheck = validateAnimationElement(el);
      if (!animCheck.safe && animCheck.reason) {
        violations.push(animCheck.reason);
      }
    }

    for (const attr of el.attributes) {
      const local = attr.localName.toLowerCase();
      const qname = attr.name.toLowerCase();

      if (local.startsWith("on")) {
        violations.push("event_handler_attribute");
        continue;
      }
      if (qname === "xml:base" || local === "base") {
        violations.push("unsafe_xml_base");
        continue;
      }
      if (qname === "xmlns" && attr.value !== SVG_NS) {
        violations.push("unsafe_xmlns");
        continue;
      }
      if (qname === "xmlns:xlink" && attr.value !== XLINK_NS) {
        violations.push("unsafe_xmlns_xlink");
        continue;
      }
      if (
        attr.namespaceURI !== null &&
        attr.namespaceURI !== XLINK_NS &&
        attr.namespaceURI !== XML_NS &&
        attr.namespaceURI !== "http://www.w3.org/2000/xmlns/"
      ) {
        violations.push("unsafe_attribute_namespace");
        continue;
      }
      if (local === "style") {
        const styleCheck = sanitizeSvgInlineStyle(attr.value);
        if (!styleCheck.safe) {
          violations.push(...styleCheck.violations);
        }
        continue;
      }
      if (
        local === "href" ||
        local === "xlink:href" ||
        local === "src" ||
        local === "action" ||
        local === "formaction" ||
        local === "data" ||
        local === "poster"
      ) {
        const val = attr.value.trim();
        if (!val) continue;
        if (tag === "image" || tag === "feImage") {
          if (
            !isSafeFragmentReference(val) &&
            !isSafeEmbeddedRasterDataUrl(val)
          ) {
            violations.push("unsafe_image_reference");
          }
        } else if (!isSafeFragmentReference(val)) {
          violations.push("external_or_unsafe_href");
        }
        continue;
      }
      if (!isSafeAttributeUrlList(attr.value)) {
        violations.push("unsafe_attribute_url");
      }
    }

    for (let i = el.children.length - 1; i >= 0; i--) {
      const child = el.children[i];
      if (child) stack.push({ el: child, inMetadata: insideMetadata });
    }
  }

  const refViolation = verifyReferenceGraph(root);
  if (refViolation) violations.push(refViolation);

  return [...new Set(violations)];
}

function getDomPurify() {
  if (typeof window !== "undefined" && window.document) {
    return createDOMPurify(window);
  }
  if (typeof globalThis !== "undefined" && "document" in globalThis) {
    return createDOMPurify(
      globalThis as unknown as Parameters<typeof createDOMPurify>[0],
    );
  }
  throw new SvgStageError(
    "invalid_svg",
    "security_validation",
    "export_restricted",
    "missing_dom_environment",
  );
}

export function sanitizeSvgMarkup(
  source: string,
  report?: SvgSanitizationReport,
): string {
  const { root } = parseSvgXml(source);
  const removedByHooks = new WeakSet<Node>();

  function recordCss(result: CssSanitizeResult) {
    if (report)
      report.cssIssues = Math.min(
        10_000,
        report.cssIssues + result.violations.length,
      );
  }

  function removeElement(element: Element) {
    if (report && element.parentNode) {
      report.removedElements++;
      removedByHooks.add(element);
    }
    element.parentNode?.removeChild(element);
  }

  function removeAttribute(element: Element, attribute: Attr) {
    if (report) {
      report.removedAttributes++;
      removedByHooks.add(attribute);
    }
    element.removeAttributeNode(attribute);
  }

  const purify = getDomPurify();
  purify.removeAllHooks();

  purify.addHook("uponSanitizeElement", (node) => {
    if (!("localName" in node) || typeof node.localName !== "string") return;
    const el = node as Element;
    const tag = el.localName;
    if (el.namespaceURI !== SVG_NS || FORBIDDEN_ELEMENTS.has(tag)) {
      removeElement(el);
      return;
    }
    if (ANIMATION_ELEMENTS.has(tag) && !validateAnimationElement(el).safe) {
      removeElement(el);
      return;
    }
    if (tag === "style") {
      const result = sanitizeSvgStylesheet(el.textContent ?? "");
      if (!result.safe) {
        recordCss(result);
        if (result.css.trim()) {
          el.textContent = result.css;
        } else {
          removeElement(el);
        }
      }
    }
  });

  purify.addHook("afterSanitizeAttributes", (node) => {
    if (!("attributes" in node)) return;
    const el = node as Element;
    const tag = el.localName;

    for (const attr of [...el.attributes]) {
      const local = attr.localName.toLowerCase();
      const qname = attr.name.toLowerCase();
      if (
        local.startsWith("on") ||
        qname === "xml:base" ||
        local === "base" ||
        local === "src" ||
        local === "action" ||
        local === "formaction" ||
        local === "poster"
      ) {
        removeAttribute(el, attr);
        continue;
      }
      if (local === "style") {
        const result = sanitizeSvgInlineStyle(attr.value);
        if (!result.safe) {
          recordCss(result);
          if (result.css.trim()) {
            el.setAttribute("style", result.css);
          } else {
            removeAttribute(el, attr);
          }
        }
        continue;
      }
      if (local === "href" || local === "xlink:href") {
        const val = attr.value.trim();
        const allowed =
          tag === "image" || tag === "feImage"
            ? isSafeFragmentReference(val) || isSafeEmbeddedRasterDataUrl(val)
            : isSafeFragmentReference(val);
        if (!allowed) {
          removeAttribute(el, attr);
        }
        continue;
      }
      if (!isSafeAttributeUrlList(attr.value)) {
        removeAttribute(el, attr);
      }
    }
  });

  try {
    const output = purify.sanitize(root, {
      USE_PROFILES: { svg: true, svgFilters: true },
      NAMESPACE: SVG_NS,
      ADD_TAGS: ALLOWED_SVG_ADD_TAGS,
      ADD_ATTR: ALLOWED_SVG_ADD_ATTR,
      FORBID_TAGS: [...FORBIDDEN_ELEMENTS],
      KEEP_CONTENT: false,
    });
    // Hook removals and DOMPurify's own removals are diagnostics only.
    if (report) {
      for (const item of purify.removed) {
        if (
          "attribute" in item &&
          item.attribute &&
          !removedByHooks.has(item.attribute)
        ) {
          report.removedAttributes++;
        } else if ("element" in item && !removedByHooks.has(item.element)) {
          report.removedElements++;
        }
      }
    }
    return output;
  } finally {
    purify.removeAllHooks();
  }
}

function hasDrawableContent(root: Element): boolean {
  if (
    root.querySelector(
      "path, rect, circle, ellipse, line, polyline, polygon, text, image",
    )
  ) {
    return true;
  }
  for (const useEl of root.querySelectorAll("use")) {
    const href =
      useEl.getAttribute("href") ?? useEl.getAttribute("xlink:href") ?? "";
    if (isSafeFragmentReference(href)) return true;
  }
  return false;
}

export function evaluateSvgExportPolicy(source: string): SvgExportDecision {
  try {
    const { root } = parseSvgXml(source);
    const violations = auditSvgTree(root);

    if (violations.length === 0) {
      return {
        mode: "original",
        allowed: true,
        svgText: source,
      };
    }

    // Cannot sanitize cyclic or oversized reference graphs reliably into SVG.
    if (
      violations.includes("cyclic_reference") ||
      violations.includes("reference_expansion_exceeded")
    ) {
      return {
        mode: "restricted",
        allowed: false,
        ...(violations[0] ? { reason: violations[0] } : {}),
        strippedFeatures: violations,
      };
    }

    const sanitization: SvgSanitizationReport = {
      removedElements: 0,
      removedAttributes: 0,
      cssIssues: 0,
      reasons: [
        ...new Set(
          violations.map((reason) =>
            reason.startsWith("css_function_") ? "css_unsafe_function" : reason,
          ),
        ),
      ].slice(0, 24),
      revalidated: false,
    };
    const sanitized = sanitizeSvgMarkup(source, sanitization);
    if (!sanitized.trim()) {
      return {
        mode: "restricted",
        allowed: false,
        reason: violations[0] ?? "sanitization_empty",
        strippedFeatures: sanitization.reasons,
        sanitization,
      };
    }

    const reParsed = parseSvgXml(sanitized);
    const remainingViolations = auditSvgTree(reParsed.root);
    if (remainingViolations.length > 0 || !hasDrawableContent(reParsed.root)) {
      return {
        mode: "restricted",
        allowed: false,
        reason:
          remainingViolations[0] ?? violations[0] ?? "no_drawable_content",
        strippedFeatures: sanitization.reasons,
        sanitization,
      };
    }

    sanitization.revalidated = true;
    return {
      mode: "sanitized",
      allowed: true,
      strippedFeatures: sanitization.reasons,
      sanitization,
      svgText: sanitized,
    };
  } catch (error) {
    const reason =
      error instanceof SvgStageError
        ? error.diagnostic.reason
        : "security_error";
    return {
      mode: "restricted",
      allowed: false,
      reason,
    };
  }
}
