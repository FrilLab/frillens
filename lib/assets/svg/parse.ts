import { SaxesParser } from "saxes";
import {
  SVG_BUDGETS,
  SVG_NS,
  type SvgParsedStats,
  SvgStageError,
} from "./types";

const FILTER_PRIMITIVE_TAGS = new Set([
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

const ANIMATION_TAGS = new Set([
  "animate",
  "animateTransform",
  "animateMotion",
  "set",
]);

export function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function looksLikeSvgText(text: string): boolean {
  const trimmed = stripUtf8Bom(text).trimStart();
  if (!trimmed.startsWith("<")) return false;
  const withoutProlog = trimmed
    .replace(/^(?:<\?xml\b[^?]*\?>\s*|<!--[\s\S]*?-->\s*)+/i, "")
    .trimStart();
  return /^<(?:[a-zA-Z_][\w-]*:)?svg(?:\s|>|\/|$)/i.test(withoutProlog);
}

export function decodeSvgBytes(
  bytes: Uint8Array,
  maxBytes: number = SVG_BUDGETS.maxNetworkBytes,
): string {
  if (bytes.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "empty_response",
    );
  }
  if (bytes.length > maxBytes) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "source_bytes_exceeded",
    );
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const cleaned = stripUtf8Bom(decoded);
    if (!cleaned.trim()) {
      throw new SvgStageError(
        "invalid_svg",
        "decoding",
        "invalid_svg",
        "blank_svg_source",
      );
    }
    return cleaned;
  } catch (error) {
    if (error instanceof SvgStageError) throw error;
    throw new SvgStageError(
      "invalid_svg",
      "decoding",
      "invalid_svg",
      "invalid_utf8",
    );
  }
}

export function decodeSvgContent(
  content: string,
  encoding: string,
  maxBytes: number = SVG_BUDGETS.maxNetworkBytes,
): { source: string; bytes: Uint8Array<ArrayBuffer> } {
  if (typeof content !== "string" || content.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "missing_response_body",
    );
  }
  if (encoding === "base64") {
    const compact = content.replace(/\s+/g, "");
    if (compact.length > Math.ceil(maxBytes / 3) * 4) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "base64_oversize",
      );
    }
    let binary: string;
    try {
      binary = atob(compact);
    } catch {
      throw new SvgStageError(
        "invalid_svg",
        "decoding",
        "invalid_svg",
        "invalid_base64",
      );
    }
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const source = decodeSvgBytes(bytes, maxBytes);
    return { source, bytes };
  }
  if (encoding !== "") {
    throw new SvgStageError(
      "unsupported",
      "decoding",
      "invalid_svg",
      "unsupported_encoding",
    );
  }
  const source = stripUtf8Bom(content);
  if (source.length > maxBytes) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "source_bytes_exceeded",
    );
  }
  const bytes = new TextEncoder().encode(source);
  if (bytes.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "empty_response",
    );
  }
  if (bytes.length > maxBytes) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "source_bytes_exceeded",
    );
  }
  return { source, bytes };
}

/**
 * Detect DTD declarations (`<!DOCTYPE`, `<!ENTITY`, etc.) and non-XML
 * processing instructions outside XML comments and `<![CDATA[...]]>` blocks.
 */
export function findUnsafeXmlConstruct(source: string): string | null {
  const withoutCommentsAndCdata = source.replace(
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g,
    " ",
  );
  if (
    /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i.test(
      withoutCommentsAndCdata,
    )
  ) {
    return "dtd_prohibited";
  }
  const piMatches = withoutCommentsAndCdata.matchAll(/<\?([a-zA-Z_][\w:-]*)/g);
  for (const match of piMatches) {
    const target = match[1]?.toLowerCase();
    if (target && target !== "xml") {
      return "processing_instruction_prohibited";
    }
  }
  return null;
}

function validateGraphicsBudget(root: Element): void {
  const width = Number.parseFloat(root.getAttribute("width") ?? "");
  const height = Number.parseFloat(root.getAttribute("height") ?? "");
  if (
    width > 16_384 ||
    height > 16_384 ||
    width * height > SVG_BUDGETS.maxDecodedPixels
  ) {
    throw new SvgStageError(
      "oversize",
      "security_validation",
      "size_limit_exceeded",
      "svg_dimensions_exceeded",
    );
  }
}

/**
 * Parse untrusted XML as data, never as browser markup. Saxes resolves only
 * predefined XML entities and numeric references; no custom entity resolver
 * is installed. Build a detached XML document with no browsing context.
 * The resulting tree is for inspection only, never for insertion into a view.
 */
function parseDetachedXml(source: string): XMLDocument {
  const parsed = document.implementation.createDocument(null, "", null);
  const parser = new SaxesParser({ xmlns: true });
  const stack: Element[] = [];
  let elements = 0;

  function prohibit(reason: string): never {
    throw new SvgStageError(
      "svgUnsupported",
      "security_validation",
      "export_restricted",
      reason,
    );
  }

  parser.on("error", (error) => {
    throw error;
  });
  parser.on("doctype", () => prohibit("dtd_prohibited"));
  parser.on("processinginstruction", () =>
    prohibit("processing_instruction_prohibited"),
  );
  parser.on("xmldecl", ({ version, encoding }) => {
    // All acquisition paths decode UTF-8. Reject declarations that would
    // cause the original bytes to be interpreted differently by a renderer.
    if (version !== "1.0" || (encoding && encoding.toLowerCase() !== "utf-8")) {
      prohibit("unsupported_xml_declaration");
    }
  });
  parser.on("opentag", (tag) => {
    elements++;
    if (elements > SVG_BUDGETS.maxElements) {
      throw new SvgStageError(
        "oversize",
        "xml_parsing",
        "size_limit_exceeded",
        "element_count_exceeded",
      );
    }
    if (stack.length >= SVG_BUDGETS.maxDepth) {
      throw new SvgStageError(
        "oversize",
        "xml_parsing",
        "size_limit_exceeded",
        "nesting_depth_exceeded",
      );
    }
    const node = parsed.createElementNS(tag.uri || null, tag.name);
    for (const attr of Object.values(tag.attributes)) {
      node.setAttributeNS(attr.uri || null, attr.name, attr.value);
    }
    const parent = stack.at(-1) ?? parsed;
    parent.appendChild(node);
    stack.push(node);
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.on("text", (value) => {
    // Outside-root whitespace is permitted XML but not a Document text node.
    stack.at(-1)?.appendChild(parsed.createTextNode(value));
  });
  parser.on("cdata", (value) => {
    stack.at(-1)?.appendChild(parsed.createCDATASection(value));
  });
  parser.on("comment", (value) => {
    const parent = stack.at(-1) ?? parsed;
    parent.appendChild(parsed.createComment(value));
  });

  parser.write(source).close();
  return parsed;
}

export function parseSvgXml(source: string): {
  document: Document;
  root: SVGSVGElement | Element;
  stats: SvgParsedStats;
} {
  if (
    source.length > SVG_BUDGETS.maxNetworkBytes ||
    new TextEncoder().encode(source).length > SVG_BUDGETS.maxNetworkBytes
  ) {
    throw new SvgStageError(
      "oversize",
      "xml_parsing",
      "size_limit_exceeded",
      "source_bytes_exceeded",
    );
  }
  const unsafeConstruct = findUnsafeXmlConstruct(source);
  if (unsafeConstruct) {
    throw new SvgStageError(
      "svgUnsupported",
      "security_validation",
      "export_restricted",
      unsafeConstruct,
    );
  }

  let parsed: XMLDocument;
  try {
    parsed = parseDetachedXml(source);
  } catch (error) {
    if (error instanceof SvgStageError) throw error;
    throw new SvgStageError(
      "invalid_svg",
      "xml_parsing",
      "invalid_svg",
      "xml_parsererror",
    );
  }

  const root = parsed.documentElement;
  if (root?.localName !== "svg" || root.namespaceURI !== SVG_NS) {
    throw new SvgStageError(
      "invalid_svg",
      "xml_parsing",
      "invalid_svg",
      "missing_svg_root",
    );
  }

  validateGraphicsBudget(root);

  // Check top-level document nodes for unexpected processing instructions.
  for (const node of parsed.childNodes) {
    if (node.nodeType === 7 && node.nodeName.toLowerCase() !== "xml") {
      throw new SvgStageError(
        "svgUnsupported",
        "security_validation",
        "export_restricted",
        "processing_instruction_prohibited",
      );
    }
  }

  const stats: SvgParsedStats = {
    elementCount: 0,
    maxDepth: 0,
    filterCount: 0,
    filterPrimitiveCount: 0,
    maxPrimitivesPerFilter: 0,
    embeddedImageBytes: 0,
    hasScripts: false,
    hasEventHandlers: false,
    hasForeignObject: false,
    hasExternalRefs: false,
    hasAnimations: false,
  };

  const stack: Array<{ node: Element; depth: number; inFilter: boolean }> = [
    { node: root, depth: 1, inFilter: false },
  ];
  const filterChildrenCounts = new Map<Element, number>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const { node, depth, inFilter } = current;

    stats.elementCount += 1;
    if (stats.elementCount > SVG_BUDGETS.maxElements) {
      throw new SvgStageError(
        "oversize",
        "xml_parsing",
        "size_limit_exceeded",
        "element_count_exceeded",
      );
    }
    if (depth > stats.maxDepth) stats.maxDepth = depth;
    if (depth > SVG_BUDGETS.maxDepth) {
      throw new SvgStageError(
        "oversize",
        "xml_parsing",
        "size_limit_exceeded",
        "nesting_depth_exceeded",
      );
    }

    const localName = node.localName;
    if (localName === "script") stats.hasScripts = true;
    if (localName === "foreignObject") stats.hasForeignObject = true;
    if (ANIMATION_TAGS.has(localName)) stats.hasAnimations = true;

    if (inFilter) {
      const excessive = [
        ["stdDeviation", 256],
        ["order", 15],
        ["numOctaves", 8],
      ].some(([name, cap]) =>
        node
          .getAttribute(String(name))
          ?.trim()
          .split(/[ ,]+/)
          .some((value) => Math.abs(Number(value)) > Number(cap)),
      );
      if (excessive)
        throw new SvgStageError(
          "oversize",
          "security_validation",
          "size_limit_exceeded",
          "filter_cost_exceeded",
        );
    }

    if (localName === "filter") {
      stats.filterCount += 1;
      if (stats.filterCount > SVG_BUDGETS.maxFilters) {
        throw new SvgStageError(
          "oversize",
          "xml_parsing",
          "size_limit_exceeded",
          "filter_count_exceeded",
        );
      }
      filterChildrenCounts.set(node, 0);
    } else if (inFilter && FILTER_PRIMITIVE_TAGS.has(localName)) {
      stats.filterPrimitiveCount += 1;
      if (stats.filterPrimitiveCount > SVG_BUDGETS.maxFilterPrimitives) {
        throw new SvgStageError(
          "oversize",
          "xml_parsing",
          "size_limit_exceeded",
          "filter_primitive_count_exceeded",
        );
      }
    }

    for (const attr of node.attributes) {
      const attrName = attr.localName.toLowerCase();
      if (attrName.startsWith("on")) {
        stats.hasEventHandlers = true;
      }
      if (
        (localName === "image" || localName === "feImage") &&
        (attrName === "href" || attrName === "xlink:href")
      ) {
        const value = attr.value.trim();
        if (value.startsWith("data:")) {
          stats.embeddedImageBytes += value.length;
          if (stats.embeddedImageBytes > SVG_BUDGETS.maxEmbeddedImageBytes) {
            throw new SvgStageError(
              "oversize",
              "xml_parsing",
              "size_limit_exceeded",
              "embedded_image_budget_exceeded",
            );
          }
        } else if (value && !value.startsWith("#")) {
          stats.hasExternalRefs = true;
        }
      } else if (
        (attrName === "href" ||
          attrName === "xlink:href" ||
          attrName === "src") &&
        attr.value.trim() &&
        !attr.value.trim().startsWith("#")
      ) {
        stats.hasExternalRefs = true;
      }
    }

    // Check child nodes for ProcessingInstruction
    for (const child of node.childNodes) {
      if (child.nodeType === 7) {
        throw new SvgStageError(
          "svgUnsupported",
          "security_validation",
          "export_restricted",
          "processing_instruction_prohibited",
        );
      }
    }

    const children = node.children;
    if (localName === "filter") {
      const primitiveChildren = Array.from(children).filter((c) =>
        FILTER_PRIMITIVE_TAGS.has(c.localName),
      ).length;
      if (primitiveChildren > stats.maxPrimitivesPerFilter) {
        stats.maxPrimitivesPerFilter = primitiveChildren;
      }
      if (primitiveChildren > SVG_BUDGETS.maxPrimitivesPerFilter) {
        throw new SvgStageError(
          "oversize",
          "xml_parsing",
          "size_limit_exceeded",
          "filter_complexity_exceeded",
        );
      }
    }

    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) {
        stack.push({
          node: child,
          depth: depth + 1,
          inFilter: inFilter || localName === "filter",
        });
      }
    }
  }

  return { document: parsed, root, stats };
}
