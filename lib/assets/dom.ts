import type {
  AssetClassification,
  AssetFormat,
  DeclaredImageCandidate,
} from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import { classifyAssetMimeType } from "./classify";
import { classifyExtendedExtension } from "./extended-formats";
import { isLocalBlobUrl, MAX_DATA_URL, MAX_LOCAL_TOTAL } from "./local";
import {
  type DomMedia,
  mergeObservedMediaAsset,
  parseDomMediaList,
} from "./media-discovery";
import { assetFilename } from "./resource";

export type { DomMedia };
export { mergeObservedMediaAsset };

import { parseSvgHint } from "./svg/resolver";
import { SVG_VISUAL_PROPERTIES } from "./svg/styles";
import { SVG_BUDGETS, type SvgHint } from "./svg/types";

export const MAX_INLINE_BYTES = SVG_BUDGETS.maxInlineBytes;
export const MAX_INLINE_TOTAL = SVG_BUDGETS.maxInlineTotalBytes;

export interface DomCoverage {
  scannedElements: number;
  truncated: boolean;
  skippedCrossOriginFrames: number;
  sameOriginFrames?: number;
  skippedClosedShadow: number;
}

// Single shared page-document scanner used by both DevTools (via eval) and
// Popup (via chrome.scripting.executeScript). Fixed, bundled, read-only,
// traversing top document, open shadow roots, and accessible same-origin frames.
// Treat its return value as untrusted.
export function collectDocumentAssets(
  svgProperties: readonly string[],
  limits: {
    maxInlineBytes: number;
    maxInlineTotalBytes: number;
    maxInlineResults: number;
    maxNodeStylesPerSvg: number;
    maxNodeStylesPerScan: number;
  },
  includeObservedHistory = false,
  includeAdvancedHistory = includeObservedHistory,
  selected = { images: true, media: false, models: true, fonts: true },
) {
  const urls: {
    url: string;
    source: "dom" | "background";
    sources?: ("dom" | "background")[];
    observedSize?: number;
    modelReference?: true;
    dimensions?: { width: number; height: number };
    domContext?: AssetDomContext;
    declaredImage?: DeclaredImageCandidate;
    fontEvidence?: true;
  }[] = [];
  const media: {
    url: string;
    elementId?: string;
    type?: string;
    category?: "audio" | "video";
    duration?: number;
    poster?: string;
    observedSize?: number;
    status?: "protected" | "stream_or_blob" | "unresolved_stream";
    dimensions?: { width: number; height: number };
    isMediaStream?: boolean;
    isSrcObject?: boolean;
    httpStatus?: number;
  }[] = [];
  const svgs: string[] = [];
  const svgHints: {
    color: string;
    fill: string;
    stroke: string;
    reducedMotion: boolean;
    bounds?: number[];
    nodes?: unknown[];
  }[] = [];
  const urlIndex = new Map<string, number>();
  const documentUrls = new Set<string>();
  const pixelUrls = new Set<string>();
  const declaredImages = new Map<string, DeclaredImageCandidate>();
  const declaredContexts = new Map<string, AssetDomContext>();
  let declaredChars = 0;
  let bytes = 0;
  let localBytes = 0;
  let svgNodeBudget = limits.maxNodeStylesPerScan;
  let scannedElements = 0;
  let truncated = false;
  let skippedCrossOriginFrames = 0;
  const skippedClosedShadow = 0;
  const reducedMotion =
    selected.images && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const containerIds = new WeakMap<Element, string>();
  let nextContainerId = 0;
  const frameTimingDocuments = new Set<Document>();
  const cleanText = (value: string | null | undefined, max: number) => {
    if (!value) return undefined;
    const collapsed = value.replace(/\s+/g, " ").trim();
    return collapsed ? collapsed.slice(0, max) : undefined;
  };
  const pageHeading = selected.images
    ? (cleanText(document.querySelector("h1")?.textContent, 120) ??
      cleanText(document.title, 120))
    : undefined;
  const containerKeyFor = (el: Element): string | undefined => {
    const anchor =
      el.closest(
        "section, article, ul, ol, [data-material], [data-asset-id]",
      ) ??
      el.parentElement?.parentElement ??
      el.parentElement;
    if (
      !anchor ||
      anchor === document.body ||
      anchor === document.documentElement
    )
      return undefined;
    let id = containerIds.get(anchor);
    if (!id) {
      id = `c${++nextContainerId}`;
      containerIds.set(anchor, id);
    }
    return id;
  };
  const extractDomContext = (
    el: Element,
    isVideoPoster = false,
  ): AssetDomContext | undefined => {
    const ctx: AssetDomContext = {};
    const alt = cleanText(el.getAttribute("alt"), 160);
    const title = cleanText(el.getAttribute("title"), 160);
    const ariaLabel = cleanText(el.getAttribute("aria-label"), 160);
    if (alt) ctx.alt = alt;
    if (title) ctx.title = title;
    if (ariaLabel) ctx.ariaLabel = ariaLabel;
    const figure = el.closest("figure");
    const caption = cleanText(
      figure?.querySelector("figcaption")?.textContent,
      160,
    );
    if (caption) ctx.caption = caption;
    const card = el.closest("figure, li, a, article") ?? el.parentElement;
    if (card) {
      const text = cleanText(card.textContent, 180);
      if (text && text.length <= 160) ctx.contextText = text;
      const headingEl =
        card.querySelector("h1, h2, h3, h4, h5, h6") ??
        card
          .closest("section, article")
          ?.querySelector("h1, h2, h3, h4, h5, h6");
      const heading = cleanText(headingEl?.textContent, 140);
      if (heading) ctx.heading = heading;
    }
    const attrs: Record<string, string> = {};
    let attrCount = 0;
    const attrNameRe =
      /^data-(?:map|type|role|channel|material|texture|asset|res|resolution|size|variant|name|kind|preview|id|label|category)/i;
    for (const sourceEl of [el, el.parentElement]) {
      if (!sourceEl || attrCount >= 8) break;
      for (const attr of Array.from(sourceEl.attributes)) {
        if (attrCount >= 8) break;
        if (!attrNameRe.test(attr.name)) continue;
        const val = cleanText(attr.value, 80);
        if (val && !(attr.name in attrs)) {
          attrs[attr.name] = val;
          attrCount += 1;
        }
      }
    }
    if (attrCount > 0) ctx.dataAttrs = attrs;
    const cKey = containerKeyFor(el);
    if (cKey) ctx.containerKey = cKey;
    if (pageHeading) ctx.pageHeading = pageHeading;
    if (isVideoPoster) ctx.isVideoPoster = true;
    return Object.keys(ctx).length > 0 ? ctx : undefined;
  };

  const add = (
    value: string,
    source: "dom" | "background",
    baseUri: string,
    width?: number,
    height?: number,
    domContext?: AssetDomContext,
  ) => {
    if (!value.trim() || value.startsWith("#") || value.length > 131072) return;
    const dims =
      typeof width === "number" &&
      typeof height === "number" &&
      width > 0 &&
      height > 0
        ? { width: Math.round(width), height: Math.round(height) }
        : undefined;
    if (value.startsWith("data:") || value.startsWith("blob:")) {
      const idx = urlIndex.get(value);
      if (idx !== undefined) {
        const existing = urls[idx];
        if (existing) {
          if (dims && !existing.dimensions) existing.dimensions = dims;
          if (domContext && !existing.domContext)
            existing.domContext = domContext;
          if (!existing.sources?.includes(source)) {
            existing.sources = [
              ...(existing.sources ?? [existing.source]),
              source,
            ];
          }
        }
        return;
      }
      if (urls.length >= 200 || localBytes + value.length > 1048576) {
        truncated = true;
        return;
      }
      localBytes += value.length;
      urlIndex.set(value, urls.length);
      urls.push({
        url: value,
        source,
        sources: [source],
        ...(dims ? { dimensions: dims } : {}),
        ...(domContext ? { domContext } : {}),
      });
      return;
    }
    if (value.length > 8192) return;
    try {
      const url = new URL(value, baseUri);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      ) {
        return;
      }
      url.hash = "";
      if (documentUrls.has(url.href)) return;
      // All asset inspectors use intrinsic dimensions, not CSS size or URL keywords.
      if (url.origin !== location.origin && dims) {
        if (dims.width === 1 && dims.height === 1) {
          if (pixelUrls.size < 200) pixelUrls.add(url.href);
          return;
        }
        pixelUrls.delete(url.href);
      }
      if (pixelUrls.has(url.href)) return;
      const idx = urlIndex.get(url.href);
      if (idx !== undefined) {
        const existing = urls[idx];
        if (existing) {
          if (dims && !existing.dimensions) existing.dimensions = dims;
          if (domContext && !existing.domContext)
            existing.domContext = domContext;
          if (!existing.sources?.includes(source)) {
            existing.sources = [
              ...(existing.sources ?? [existing.source]),
              source,
            ];
          }
        }
        return;
      }
      if (urls.length >= 200) {
        truncated = true;
        return;
      }
      urlIndex.set(url.href, urls.length);
      urls.push({
        url: url.href,
        source,
        sources: [source],
        ...(dims ? { dimensions: dims } : {}),
        ...(domContext ? { domContext } : {}),
      });
    } catch {}
  };

  // Keep in sync with the other self-contained isolated image scanner.
  // The srcset URL token may contain commas; only trailing commas delimit
  // URL-only candidates. Descriptor tokens are separated by ASCII whitespace.
  function responsiveSources(value: string | null) {
    const candidates: { url: string; width?: number; density?: number }[] = [];
    if (!value || value.length > 32768) return candidates;
    const whitespace = /[\t\n\f\r ]/;
    let index = 0;
    while (index < value.length && candidates.length < 32) {
      while (
        index < value.length &&
        (whitespace.test(value.charAt(index)) || value.charAt(index) === ",")
      )
        index++;
      const start = index;
      while (index < value.length && !whitespace.test(value.charAt(index)))
        index++;
      const token = value.slice(start, index);
      if (!token) break;
      const url = token.replace(/,+$/, "");
      let descriptor = "";
      if (url === token) {
        const start = index;
        while (index < value.length && value.charAt(index) !== ",") index++;
        descriptor = value.slice(start, index).trim();
      }
      if (!url || url.length > 8192) continue;
      if (!descriptor) {
        candidates.push({ url });
        continue;
      }
      const width = /^([1-9]\d*)w$/.exec(descriptor);
      const density = /^((?:\d+(?:\.\d+)?|\.\d+))x$/.exec(descriptor);
      const w = Number(width?.[1]);
      const x = Number(density?.[1]);
      if (width && Number.isSafeInteger(w) && w <= 65536)
        candidates.push({ url, width: w });
      else if (density && Number.isFinite(x) && x > 0 && x <= 16)
        candidates.push({ url, density: x });
    }
    return candidates.sort(
      (a, b) =>
        (b.width ?? 0) - (a.width ?? 0) || (b.density ?? 0) - (a.density ?? 0),
    );
  }

  function declaredImageSources(node: Element) {
    const result: { url: string; width?: number; density?: number }[] = [];
    for (const attribute of [
      "srcset",
      "data-srcset",
      "data-lazy-srcset",
      "data-original-srcset",
    ]) {
      result.push(...responsiveSources(node.getAttribute(attribute)));
    }
    for (const attribute of [
      "data-src",
      "data-lazy-src",
      "data-original",
      "data-original-src",
      "data-full-src",
      "data-large-src",
    ]) {
      const url = node.getAttribute(attribute)?.trim();
      if (url && url.length <= 8192) result.push({ url });
    }
    return result
      .sort(
        (a, b) =>
          (b.width ?? 0) - (a.width ?? 0) ||
          (b.density ?? 0) - (a.density ?? 0),
      )
      .slice(0, 16);
  }

  function declareImage(
    value: string,
    baseUri: string,
    hint: DeclaredImageCandidate = {},
    domContext?: AssetDomContext,
  ) {
    if (!value || value.startsWith("#") || value.length > 8192) return;
    try {
      const url = new URL(value, baseUri);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.href.length > 8192
      )
        return;
      url.hash = "";
      const previous = declaredImages.get(url.href);
      if (
        !previous &&
        (declaredImages.size >= 80 || declaredChars + url.href.length > 262144)
      )
        return;
      if (!previous) declaredChars += url.href.length;
      if (domContext && !declaredContexts.has(url.href)) {
        declaredContexts.set(url.href, domContext);
      }
      const width = Math.max(previous?.width ?? 0, hint.width ?? 0);
      const density = Math.max(previous?.density ?? 0, hint.density ?? 0);
      declaredImages.set(url.href, {
        ...(width ? { width } : {}),
        ...(density ? { density } : {}),
      });
    } catch {}
  }

  const extractCssUrls = (value: string, baseUri: string) => {
    if (!value || value === "none" || value.length > 131072) return;
    const urlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi;
    for (const match of value.matchAll(urlPattern)) {
      const url = match[1] ?? match[2] ?? match[3];
      if (url && !url.includes("\\")) add(url, "background", baseUri);
    }
    const imageSetPattern = /(?:-webkit-)?image-set\(([^)]+)\)/gi;
    for (const setMatch of value.matchAll(imageSetPattern)) {
      const body = setMatch[1] ?? "";
      const quotedPattern = /(?:"([^"]+)"|'([^']+)')/g;
      for (const qMatch of body.matchAll(quotedPattern)) {
        const url = qMatch[1] ?? qMatch[2];
        if (url && !url.includes("\\")) add(url, "background", baseUri);
      }
    }
  };

  const backgrounds = (
    element: Element,
    pseudo: string | null,
    baseUri: string,
  ) => {
    const style = getComputedStyle(element, pseudo);
    extractCssUrls(style.backgroundImage, baseUri);
    extractCssUrls(style.maskImage, baseUri);
    extractCssUrls(style.getPropertyValue("-webkit-mask-image"), baseUri);
    extractCssUrls(style.listStyleImage, baseUri);
    extractCssUrls(style.borderImageSource, baseUri);
    if (pseudo && style.content?.includes("url(")) {
      extractCssUrls(style.content, baseUri);
    }
  };

  const visitedRoots = new Set<Node>();
  const scanRoot = (
    rootNode: Element | ShadowRoot,
    doc: Document,
    depth: number,
  ) => {
    if (depth > 8 || visitedRoots.has(rootNode) || scannedElements >= 3000) {
      if (scannedElements >= 3000) truncated = true;
      return;
    }
    visitedRoots.add(rootNode);
    // An HTML document is not an image, even when an empty or self-referential
    // image attribute resolves to its own navigation URL.
    if (
      doc.contentType === "text/html" ||
      doc.contentType === "application/xhtml+xml"
    ) {
      try {
        const url = new URL(doc.URL);
        url.hash = "";
        documentUrls.add(url.href);
      } catch {}
    }
    const baseUri = doc.baseURI || location.href;
    const walker = doc.createTreeWalker(rootNode, NodeFilter.SHOW_ELEMENT);
    let element: Node | null =
      rootNode.nodeType === 1 ? walker.currentNode : walker.nextNode();
    while (element) {
      if (scannedElements >= 3000) {
        truncated = true;
        break;
      }
      scannedElements += 1;
      const node = element as Element;
      const tag = node.localName;
      const isHtml = node.namespaceURI === "http://www.w3.org/1999/xhtml";
      if (
        selected.models &&
        isHtml &&
        tag === "model-viewer" &&
        node.getRootNode() === document
      ) {
        const source = node.getAttribute("src")?.trim();
        if (
          source &&
          source.length <= 8192 &&
          (source.startsWith("blob:") ||
            /\.(?:gltf|glb)(?:[?#]|$)/i.test(source))
        ) {
          add(source, "dom", baseUri);
          if (source.startsWith("blob:")) {
            const index = urlIndex.get(source);
            const item = index === undefined ? undefined : urls[index];
            if (item) {
              item.source = "dom";
              item.modelReference = true;
            }
          }
        }
      }
      if (selected.images && isHtml && tag === "img") {
        const image = node as HTMLImageElement;
        const fallback = image.getAttribute("src")?.trim() ? image.src : "";
        const current = image.currentSrc || fallback;
        const decoded = image.complete && image.naturalWidth > 0;
        const pending =
          !decoded &&
          (image.getAttribute("loading") === "lazy" ||
            (!image.currentSrc && Boolean(image.srcset)));
        const domContext = extractDomContext(image);
        if (pending) {
          declareImage(current, baseUri, {}, domContext);
        } else {
          add(
            current,
            "dom",
            baseUri,
            decoded ? image.naturalWidth : 0,
            decoded ? image.naturalHeight : 0,
            domContext,
          );
        }
        if (fallback && fallback !== current) declareImage(fallback, baseUri);
        for (const candidate of declaredImageSources(image)) {
          const { url, ...hint } = candidate;
          declareImage(url, baseUri, hint);
        }
      }
      if (
        selected.images &&
        isHtml &&
        tag === "source" &&
        node.parentElement?.localName === "picture"
      ) {
        for (const candidate of declaredImageSources(node)) {
          const { url, ...hint } = candidate;
          declareImage(url, baseUri, hint);
        }
      }
      // A video poster is a visual asset; never collect its media source.
      if (selected.images && isHtml && tag === "video") {
        const visual = node as HTMLVideoElement;
        if (visual.poster)
          add(
            visual.poster,
            "dom",
            baseUri,
            undefined,
            undefined,
            extractDomContext(visual, true),
          );
      }
      if (
        selected.images &&
        node.namespaceURI === "http://www.w3.org/2000/svg" &&
        (tag === "image" || tag === "use" || tag === "feImage")
      ) {
        const href =
          node.getAttribute("href") ??
          node.getAttributeNS("http://www.w3.org/1999/xlink", "href");
        if (href && !href.startsWith("#")) add(href, "dom", baseUri);
      }
      if (
        selected.images &&
        node.namespaceURI === "http://www.w3.org/2000/svg" &&
        tag === "svg" &&
        !(node as SVGSVGElement).ownerSVGElement &&
        svgs.length < limits.maxInlineResults &&
        bytes < limits.maxInlineTotalBytes
      ) {
        const element = node as SVGSVGElement;
        const code = new XMLSerializer().serializeToString(element);
        if (code.length <= limits.maxInlineBytes) {
          const size = new TextEncoder().encode(code).length;
          if (
            size <= limits.maxInlineBytes &&
            bytes + size <= limits.maxInlineTotalBytes
          ) {
            svgs.push(code);
            const style = getComputedStyle(element);
            let bounds: number[] | undefined;
            try {
              const box = element.getBBox();
              bounds = [box.x, box.y, box.width, box.height];
            } catch {}
            const nodes: {
              index: number;
              tag: string;
              values: Record<string, string>;
              motion: {
                property: string;
                values: unknown[];
                times: number[];
                duration: number;
                repeat: number;
              }[];
            }[] = [];
            const elements =
              svgNodeBudget > 0
                ? [
                    element,
                    ...Array.from(element.querySelectorAll("*")).slice(
                      0,
                      Math.min(
                        limits.maxNodeStylesPerSvg - 1,
                        svgNodeBudget - 1,
                      ),
                    ),
                  ]
                : [];
            svgNodeBudget -= elements.length;
            const index = new Map(elements.map((node, idx) => [node, idx]));
            for (const [idx, node] of elements.entries()) {
              if (
                node.localName === "animate" ||
                node.localName === "animateTransform" ||
                node.localName === "animateMotion" ||
                node.localName === "set" ||
                node.localName === "mpath"
              ) {
                continue;
              }
              if (
                node.closest(
                  "defs, symbol, filter, mask, clipPath, pattern, marker",
                ) &&
                node.localName !== "stop"
              ) {
                continue;
              }
              const values: Record<string, string> = {};
              const computed = getComputedStyle(node);
              for (const key of svgProperties) {
                let value = computed.getPropertyValue(key).trim();
                const match = /^url\(["']?([^"')]+)["']?\)$/.exec(value);
                if (match) {
                  try {
                    const url = new URL(match[1] ?? "", baseUri);
                    const here = new URL(doc.URL);
                    here.hash = "";
                    const hash = url.hash;
                    url.hash = "";
                    if (url.href === here.href && /^#[\w.-]+$/.test(hash)) {
                      value = `url(${hash})`;
                    }
                  } catch {}
                }
                if (value && value.length <= 256) values[key] = value;
              }
              nodes.push({
                index: idx,
                tag: node.localName,
                values,
                motion: [],
              });
            }
            if (!reducedMotion) {
              let count = 0;
              for (const animation of element
                .getAnimations({ subtree: true })
                .slice(0, 24)) {
                if (count >= 12 || animation.playState !== "running") continue;
                const effect = animation.effect as KeyframeEffect | null;
                if (
                  !effect ||
                  !("getKeyframes" in effect) ||
                  !effect.target ||
                  effect.pseudoElement
                ) {
                  continue;
                }
                const targetIndex = index.get(effect.target as Element);
                const target = nodes.find((node) => node.index === targetIndex);
                if (!target || target.motion.length >= 3) continue;
                const timing = effect.getTiming();
                if (
                  timing.direction !== "normal" ||
                  timing.easing !== "linear" ||
                  timing.delay !== 0 ||
                  timing.iterationStart !== 0 ||
                  animation.playbackRate !== 1 ||
                  typeof timing.duration !== "number" ||
                  timing.duration < 500 ||
                  timing.duration > 60000
                ) {
                  continue;
                }
                const frames = effect.getKeyframes();
                if (
                  frames.length < 2 ||
                  frames.length > 12 ||
                  frames.some(
                    (frame) =>
                      frame.easing !== "linear" ||
                      (frame.composite !== "auto" &&
                        frame.composite !== "replace"),
                  )
                ) {
                  continue;
                }
                for (const [property, key] of [
                  ["opacity", "opacity"],
                  ["stroke-opacity", "strokeOpacity"],
                  ["fill-opacity", "fillOpacity"],
                  ["stroke-width", "strokeWidth"],
                  ["stroke-dashoffset", "strokeDashoffset"],
                ] as const) {
                  if (count >= 12 || target.motion.length >= 3) break;
                  if (target.motion.some((m) => m.property === property))
                    continue;
                  const values = frames.map(
                    (frame) =>
                      (frame as unknown as Record<string, unknown>)[key],
                  );
                  if (
                    !values.every(
                      (v) => typeof v === "string" && v.length <= 24,
                    )
                  ) {
                    continue;
                  }
                  target.motion.push({
                    property,
                    values,
                    times: frames.map((frame) => frame.computedOffset ?? -1),
                    duration: timing.duration,
                    repeat: Math.min(
                      20,
                      Math.max(1, Math.floor(timing.iterations ?? 1)),
                    ),
                  });
                  count++;
                }
              }
            }
            svgHints.push({
              color: style.color,
              fill: style.fill,
              stroke: style.stroke,
              reducedMotion,
              ...(bounds ? { bounds } : {}),
              nodes,
            });
            bytes += size;
          }
        }
      }
      if (selected.images) {
        backgrounds(node, null, baseUri);
        backgrounds(node, "::before", baseUri);
        backgrounds(node, "::after", baseUri);
        backgrounds(node, "::marker", baseUri);
      }
      if (node.shadowRoot) scanRoot(node.shadowRoot, doc, depth + 1);
      if (isHtml && tag === "iframe") {
        try {
          const frameDoc = (node as HTMLIFrameElement).contentDocument;
          if (frameDoc?.documentElement) {
            if (
              frameDoc !== document &&
              frameDoc.location?.origin === location.origin &&
              frameTimingDocuments.size < 8 &&
              depth < 8 &&
              scannedElements < 3000
            ) {
              frameTimingDocuments.add(frameDoc);
            }
            scanRoot(frameDoc.documentElement, frameDoc, depth + 1);
          } else {
            skippedCrossOriginFrames += 1;
          }
        } catch {
          skippedCrossOriginFrames += 1;
        }
      }
      element = walker.nextNode();
    }
  };

  function fontReferences(doc: Document) {
    const result = new Set<string>();
    let remaining = 1200;
    function visit(rules: CSSRuleList, base: string, depth: number) {
      if (depth > 4) return;
      for (let i = 0; i < rules.length && remaining > 0; i++) {
        if (result.size >= 160) break;
        remaining -= 1;
        const rule = rules[i];
        if (!rule) continue;
        if (rule.type === 5) {
          const src = (rule as CSSFontFaceRule).style.getPropertyValue("src");
          if (src.length > 8192) continue;
          for (const match of src.matchAll(
            /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi,
          )) {
            if (result.size >= 160) break;
            const value = match[1] ?? match[2] ?? match[3];
            if (!value || value.includes("\\") || value.length > 8192) continue;
            try {
              const url = new URL(value, base);
              if (
                !["http:", "https:"].includes(url.protocol) ||
                url.username ||
                url.password ||
                url.href.length > 8192
              )
                continue;
              url.hash = "";
              result.add(url.href);
            } catch {}
          }
        } else if ("cssRules" in rule) {
          try {
            visit((rule as CSSGroupingRule).cssRules, base, depth + 1);
          } catch {}
        }
      }
    }
    for (const sheet of Array.from(doc.styleSheets).slice(0, 40)) {
      if (remaining <= 0 || result.size >= 160) break;
      try {
        visit(sheet.cssRules, sheet.href ?? doc.baseURI, 0);
      } catch {
        // CSSOM access is restricted for some cross-origin stylesheets.
      }
    }
    return result;
  }

  function fontTiming(
    resource: PerformanceResourceTiming,
    url: URL,
    references: Set<string>,
  ) {
    const mime =
      (
        resource as PerformanceResourceTiming & {
          contentType?: string;
        }
      ).contentType ?? "";
    const fontMime =
      /^(?:font\/(?:woff2?|ttf|otf)|application\/(?:x-)?font-(?:woff2?|ttf|otf))(?:;|$)/i.test(
        mime.trim(),
      );
    const initiator = resource.initiatorType;
    // Google Fonts subset endpoints can hide MIME and CSSOM information.
    // This is only a candidate hint for an already observed HTTPS URL.
    const googleSubset =
      url.origin === "https://fonts.gstatic.com" &&
      ["/font", "/l/font"].includes(url.pathname) &&
      Boolean(url.searchParams.get("kit"));
    return (
      fontMime ||
      initiator === "font" ||
      (["css", "link"].includes(initiator) &&
        (references.has(url.href) ||
          googleSubset ||
          /\.(ttf|otf|woff2?)$/i.test(url.pathname)))
    );
  }

  const root = document.documentElement;
  if (!root) {
    return {
      urls,
      media,
      svgs,
      svgHints,
      origin: location.origin,
      timeOrigin: performance.timeOrigin,
      coverage: {
        scannedElements: 0,
        truncated: false,
        skippedCrossOriginFrames: 0,
        skippedClosedShadow: 0,
      },
    };
  }
  scanRoot(root, document, 0);
  // Resource Timing provides URL metadata only. "img" is the only initiator
  // that proves image usage without guessing from arbitrary fetch requests.
  const topResourceEntries = performance
    .getEntriesByType("resource")
    .slice(-1000);
  const frameResourceEntries: PerformanceEntry[] = [];
  const fontRefs = selected.fonts
    ? fontReferences(document)
    : new Set<string>();
  // Same-origin, already accessible documents only. The existing scan
  // session can safely use advisory non-media metadata for these URLs.
  // Do not promote child media requests to the top-document download scope.
  for (const frameDoc of frameTimingDocuments) {
    try {
      if (frameDoc.location?.origin !== location.origin) continue;
      const frameFontRefs = selected.fonts
        ? fontReferences(frameDoc)
        : new Set<string>();
      for (const url of frameFontRefs) {
        if (fontRefs.size >= 160) break;
        fontRefs.add(url);
      }
      const entries = frameDoc.defaultView?.performance
        .getEntriesByType("resource")
        .slice(-32);
      for (const entry of entries ?? []) {
        const resource = entry as PerformanceResourceTiming;
        const url = new URL(entry.name);
        url.hash = "";
        const observedFont =
          selected.fonts && fontTiming(resource, url, frameFontRefs);
        if (url.origin !== location.origin && !observedFont) continue;
        if (
          observedFont ||
          resource.initiatorType === "img" ||
          /\.(glb|gltf|ktx2|hdr|ttf|otf|woff2?)$/i.test(url.pathname)
        ) {
          frameResourceEntries.push(entry);
        }
      }
    } catch {
      // The frame may have navigated or no longer be accessible.
    }
  }
  const resourceEntries = [...topResourceEntries, ...frameResourceEntries];
  let advanced = 0;
  const fonts = new Set<string>();
  for (const entry of resourceEntries) {
    try {
      const url = new URL(entry.name);
      const resource = entry as PerformanceResourceTiming;
      url.hash = "";
      const font = selected.fonts && fontTiming(resource, url, fontRefs);
      const model =
        selected.models && /\.(glb|gltf|ktx2|hdr)$/i.test(url.pathname);
      const observedFont =
        font &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304);
      const sameOriginAdvanced =
        includeAdvancedHistory &&
        url.origin === location.origin &&
        (model ||
          (selected.fonts && /\.(ttf|otf|woff2?)$/i.test(url.pathname))) &&
        resource.responseStatus === 200;
      // Cross-origin timing can hide status/size without implying failure.
      // These are candidates, not validated resources.
      const observedExternalAdvanced =
        includeAdvancedHistory &&
        url.origin !== location.origin &&
        model &&
        ["fetch", "xmlhttprequest", "link"].includes(resource.initiatorType) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304);
      if (!observedFont && !sameOriginAdvanced && !observedExternalAdvanced)
        continue;
      if (font) {
        if (fonts.size >= 100 && !fonts.has(url.href)) continue;
        add(url.href, "dom", document.baseURI);
        const index = urlIndex.get(url.href);
        const item = index === undefined ? undefined : urls[index];
        if (item) {
          item.fontEvidence = true;
          fonts.add(url.href);
        }
      } else if (advanced < 30) {
        add(url.href, "dom", document.baseURI);
        advanced += 1;
      }
    } catch {}
  }
  for (const entry of resourceEntries) {
    if (
      selected.images &&
      (entry as PerformanceResourceTiming).initiatorType === "img" &&
      (!(entry as PerformanceResourceTiming).responseStatus ||
        (entry as PerformanceResourceTiming).responseStatus === 200 ||
        (entry as PerformanceResourceTiming).responseStatus === 304)
    ) {
      add(entry.name, "dom", document.baseURI);
    }
  }

  // Keep fetch/XHR raster candidates separate from the image catalog until
  // an inspected model provides an exact material reference.
  const textureCandidates = new Map<string, number | undefined>();
  let candidateChars = 0;
  if (selected.models && includeAdvancedHistory) {
    for (const entry of resourceEntries) {
      const resource = entry as PerformanceResourceTiming;
      if (
        !["fetch", "xmlhttprequest"].includes(resource.initiatorType) ||
        (resource.responseStatus &&
          resource.responseStatus !== 200 &&
          resource.responseStatus !== 304)
      )
        continue;
      try {
        const url = new URL(entry.name);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          !/\.(png|jpe?g|webp|ktx2)$/i.test(url.pathname)
        )
          continue;
        url.hash = "";
        if (
          url.href.length > 8192 ||
          textureCandidates.has(url.href) ||
          textureCandidates.size >= 100 ||
          candidateChars + url.href.length > 262144
        )
          continue;
        candidateChars += url.href.length;
        const size = resource.decodedBodySize;
        textureCandidates.set(
          url.href,
          Number.isSafeInteger(size) && size > 0 ? size : undefined,
        );
      } catch {}
    }
  }

  let generation: string | undefined;
  if (selected.fonts && includeAdvancedHistory) {
    let remainingFontRules = 800;
    let fontReferences = 0;
    const sheets = document.styleSheets;
    for (let index = 0; index < Math.min(40, sheets.length); index++) {
      const sheet = sheets[index];
      if (!sheet) continue;
      if (remainingFontRules <= 0 || fontReferences >= 20) break;
      try {
        const base = sheet.href ?? document.baseURI;
        if (new URL(base, document.baseURI).origin !== location.origin)
          continue;
        for (
          let index = 0;
          index < sheet.cssRules.length &&
          remainingFontRules > 0 &&
          fontReferences < 20;
          index++
        ) {
          remainingFontRules -= 1;
          const rule = sheet.cssRules[index];
          if (!(rule instanceof CSSFontFaceRule)) continue;
          const src = rule.style.getPropertyValue("src");
          if (src.length > 4096) continue;
          for (const match of src.matchAll(
            /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi,
          )) {
            if (fontReferences >= 20) break;
            const value = match[1] ?? match[2] ?? match[3];
            if (!value || value.includes("\\")) continue;
            try {
              const url = new URL(value, base);
              if (
                url.origin !== location.origin ||
                !/\.(ttf|otf|woff2?)$/i.test(url.pathname)
              )
                continue;
              add(url.href, "dom", base);
              fontReferences += 1;
            } catch {}
          }
        }
      } catch {}
    }
  }
  if (includeObservedHistory) {
    const scope = globalThis as typeof globalThis & {
      __frillensQuickObservationV1?: {
        generation?: string;
        selectionKey?: string;
        urls: Set<string>;
        sizes?: Map<string, number>;
        imageDimensions?: Map<string, { width: number; height: number }>;
        pixelUrls?: Set<string>;
        declaredImages?: Map<string, DeclaredImageCandidate>;
        fontUrls?: Set<string>;
      };
    };
    const current = scope.__frillensQuickObservationV1;
    const expectedSelectionKey = `${selected.images ? 1 : 0}0${selected.models ? 1 : 0}${selected.fonts ? 1 : 0}`;
    const observation =
      (current?.selectionKey === undefined &&
        selected.images &&
        selected.models &&
        selected.fonts) ||
      current?.selectionKey === expectedSelectionKey
        ? current
        : undefined;
    generation = observation?.generation;
    if (selected.images && observation?.pixelUrls instanceof Set) {
      for (const url of observation.pixelUrls) {
        if (pixelUrls.size >= 200) break;
        if (typeof url === "string" && url.length <= 8192) pixelUrls.add(url);
      }
    }
    const observed = observation?.urls;
    if (observed instanceof Set) {
      for (const url of observed) {
        if (urls.length >= 200) {
          truncated = true;
          break;
        }
        if (typeof url === "string") {
          if (
            observation?.fontUrls?.has(url) &&
            (!selected.fonts || (fonts.size >= 100 && !fonts.has(url)))
          )
            continue;
          const dimensions = observation?.imageDimensions?.get(url);
          add(
            url,
            "dom",
            document.baseURI,
            dimensions?.width,
            dimensions?.height,
          );
          if (observation?.fontUrls?.has(url)) fonts.add(url);
        }
      }
    }
    if (selected.fonts && observation?.fontUrls instanceof Set) {
      for (const url of observation.fontUrls) {
        if (fonts.size >= 100 && !fonts.has(url)) continue;
        const index = urlIndex.get(url);
        const item = index === undefined ? undefined : urls[index];
        if (item) {
          item.fontEvidence = true;
          fonts.add(url);
        }
      }
    }
    if (selected.images && observation?.declaredImages instanceof Map) {
      for (const [url, hint] of observation.declaredImages) {
        declareImage(url, document.baseURI, hint);
      }
    }
    if (observation?.sizes instanceof Map) {
      for (const item of urls) {
        const size = observation.sizes.get(item.url);
        if (
          typeof size === "number" &&
          Number.isSafeInteger(size) &&
          size > 0
        ) {
          item.observedSize = size;
        }
      }
    }
  }
  // Prioritize actual observed resources before adding unrequested variants.
  for (const [url, declaredImage] of declaredImages) {
    if (documentUrls.has(url) || pixelUrls.has(url)) continue;
    const domContext = declaredContexts.get(url);
    const index = urlIndex.get(url);
    if (index !== undefined) {
      // Timing or observer evidence can promote a pending image during this
      // scan. Preserve its DOM semantics without keeping the candidate flag.
      const existing = urls[index];
      if (existing && domContext && !existing.domContext) {
        existing.domContext = domContext;
      }
      continue;
    }
    if (urls.length >= 200) {
      truncated = true;
      break;
    }
    urlIndex.set(url, urls.length);
    urls.push({
      url,
      source: "dom",
      declaredImage,
      ...(domContext ? { domContext } : {}),
    });
  }
  // Only attach timing metadata to discovered URLs; zero can mean withheld.
  for (const entry of resourceEntries) {
    const resource = entry as PerformanceResourceTiming & {
      contentType?: string;
    };
    const size = resource.decodedBodySize;
    if (
      (resource.responseStatus &&
        resource.responseStatus !== 200 &&
        resource.responseStatus !== 304) ||
      !Number.isSafeInteger(size) ||
      size <= 0
    )
      continue;
    try {
      const url = new URL(entry.name);
      url.hash = "";
      const index = urlIndex.get(url.href);
      if (index === undefined) continue;
      const item = urls[index];
      if (item) item.observedSize = size;
    } catch {}
  }
  return {
    urls: urls.filter(
      (item) => !pixelUrls.has(item.url) && !documentUrls.has(item.url),
    ),
    ...(pixelUrls.size ? { suppressedImageUrls: [...pixelUrls] } : {}),
    textureCandidates: [...textureCandidates].map(([url, observedSize]) => ({
      url,
      source: "dom",
      observedSize,
    })),
    media,
    svgs,
    svgHints,
    origin: location.origin,
    timeOrigin: performance.timeOrigin,
    generation,
    href: location.href,
    documentMime: document.contentType,
    coverage: {
      scannedElements,
      truncated,
      skippedCrossOriginFrames,
      sameOriginFrames: frameTimingDocuments.size,
      skippedClosedShadow,
    },
  };
}

export const DOM_SCAN_LIMITS = {
  maxInlineBytes: SVG_BUDGETS.maxInlineBytes,
  maxInlineTotalBytes: SVG_BUDGETS.maxInlineTotalBytes,
  maxInlineResults: SVG_BUDGETS.maxInlineResults,
  maxNodeStylesPerSvg: SVG_BUDGETS.maxNodeStylesPerSvg,
  maxNodeStylesPerScan: SVG_BUDGETS.maxNodeStylesPerScan,
};

export const DOM_SCAN = `(${collectDocumentAssets.toString()})(${JSON.stringify(SVG_VISUAL_PROPERTIES)}, ${JSON.stringify(DOM_SCAN_LIMITS)})`;
export const DEVTOOLS_DOM_SCAN = `(${collectDocumentAssets.toString()})(${JSON.stringify(SVG_VISUAL_PROPERTIES)}, ${JSON.stringify(DOM_SCAN_LIMITS)}, false, true)`;

export interface DomImage {
  url: string;
  source: "dom" | "background";
  sources?: ("dom" | "background")[];
  classification: AssetClassification | null;
  name: string;
  observedSize?: number;
  dimensions?: { width: number; height: number };
  domContext?: AssetDomContext;
  declaredImage?: DeclaredImageCandidate;
}

const extensions: Record<string, string> = {
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/vnd.microsoft.icon",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  ktx2: "image/ktx2",
  hdr: "image/vnd.radiance",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
};

function parseDimensions(
  value: unknown,
): { width: number; height: number } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { width, height } = value as Record<string, unknown>;
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= 65536 &&
    height <= 65536
  ) {
    return { width, height };
  }
  return undefined;
}

function sanitizeContextString(
  value: unknown,
  max: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  let out = "";
  for (let i = 0; i < value.length && out.length < max * 2; i++) {
    const code = value.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? " " : value[i];
  }
  const cleaned = out.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
}

export function parseDomContext(value: unknown): AssetDomContext | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const ctx: AssetDomContext = {};
  const alt = sanitizeContextString(raw.alt, 160);
  const title = sanitizeContextString(raw.title, 160);
  const ariaLabel = sanitizeContextString(raw.ariaLabel, 160);
  const caption = sanitizeContextString(raw.caption, 160);
  const heading = sanitizeContextString(raw.heading, 140);
  const contextText = sanitizeContextString(raw.contextText, 180);
  const pageHeading = sanitizeContextString(raw.pageHeading, 120);
  const containerKey = sanitizeContextString(raw.containerKey, 32);
  if (alt) ctx.alt = alt;
  if (title) ctx.title = title;
  if (ariaLabel) ctx.ariaLabel = ariaLabel;
  if (caption) ctx.caption = caption;
  if (heading) ctx.heading = heading;
  if (contextText) ctx.contextText = contextText;
  if (pageHeading) ctx.pageHeading = pageHeading;
  if (containerKey && /^c\d+$/.test(containerKey))
    ctx.containerKey = containerKey;
  if (raw.isVideoPoster === true) ctx.isVideoPoster = true;
  if (
    typeof raw.dataAttrs === "object" &&
    raw.dataAttrs !== null &&
    !Array.isArray(raw.dataAttrs)
  ) {
    const attrs: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(
      raw.dataAttrs as Record<string, unknown>,
    )) {
      if (count >= 8) break;
      if (!/^data-[a-z0-9_-]{1,40}$/i.test(k)) continue;
      const val = sanitizeContextString(v, 80);
      if (val) {
        attrs[k.toLowerCase()] = val;
        count += 1;
      }
    }
    if (count > 0) ctx.dataAttrs = attrs;
  }
  return Object.keys(ctx).length > 0 ? ctx : undefined;
}

function parseDeclaredImage(
  value: unknown,
): DeclaredImageCandidate | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const { width, density } = value as Record<string, unknown>;
  return {
    ...(typeof width === "number" &&
    Number.isSafeInteger(width) &&
    width > 0 &&
    width <= 65536
      ? { width }
      : {}),
    ...(typeof density === "number" &&
    Number.isFinite(density) &&
    density > 0 &&
    density <= 16
      ? { density }
      : {}),
  };
}

export function parseDomImage(value: unknown): DomImage | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.url !== "string" ||
    item.url.length > 8192 ||
    (item.source !== "dom" && item.source !== "background")
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(item.url);
  } catch {
    return null;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    return null;
  }
  url.hash = "";
  const extension = url.pathname.split(".").pop()?.toLowerCase() ?? "";
  const extended = classifyExtendedExtension(extension);
  const inferred =
    classifyAssetMimeType(
      Object.hasOwn(extensions, extension) ? (extensions[extension] ?? "") : "",
    ) ?? (extended?.category === "image" ? extended : null);
  const classification: AssetClassification | null =
    item.source === "dom" &&
    item.fontEvidence === true &&
    inferred?.category !== "font"
      ? { format: "unknown", category: "font" }
      : inferred;
  const dimensions = parseDimensions(item.dimensions);
  const domContext = parseDomContext(item.domContext);
  const declaredImage =
    item.source === "dom" ? parseDeclaredImage(item.declaredImage) : undefined;
  const observedSize = item.observedSize;
  const sources = Array.isArray(item.sources)
    ? item.sources.filter(
        (s): s is "dom" | "background" => s === "dom" || s === "background",
      )
    : undefined;
  return {
    url: url.href,
    source: item.source,
    ...(sources && sources.length > 0 ? { sources } : {}),
    classification,
    name: classification ? assetFilename(url, classification.format) : "",
    ...(typeof observedSize === "number" &&
    Number.isSafeInteger(observedSize) &&
    observedSize > 0
      ? { observedSize }
      : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(domContext ? { domContext } : {}),
    ...(declaredImage ? { declaredImage } : {}),
  };
}

export function parseTextureCandidates(value: unknown): DomImage[] {
  if (!Array.isArray(value)) return [];
  const result: DomImage[] = [];
  let chars = 0;
  for (const raw of value.slice(0, 100)) {
    const item = parseDomImage(raw);
    if (
      !item ||
      !["png", "jpeg", "webp", "ktx2"].includes(
        item.classification?.format ?? "",
      ) ||
      chars + item.url.length > 262144
    )
      continue;
    chars += item.url.length;
    result.push(item);
  }
  return result;
}

function parseCoverage(value: unknown): DomCoverage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const c = value as Record<string, unknown>;
  if (
    typeof c.scannedElements !== "number" ||
    !Number.isFinite(c.scannedElements)
  )
    return undefined;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.min(10000, Math.trunc(value)))
      : 0;
  return {
    scannedElements: count(c.scannedElements),
    truncated: c.truncated === true,
    skippedCrossOriginFrames: count(c.skippedCrossOriginFrames),
    ...(count(c.sameOriginFrames) > 0
      ? { sameOriginFrames: count(c.sameOriginFrames) }
      : {}),
    skippedClosedShadow: count(c.skippedClosedShadow),
  };
}

function parseDomMedia(value: unknown): DomMedia[] {
  return parseDomMediaList(value);
}

export function parseDomSnapshot(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return { urls: [], svgs: [], locals: [] };
  }
  const item = value as Record<string, unknown>;
  const urls: DomImage[] = [];
  const svgs: string[] = [];
  const locals: {
    url: string;
    source: "dom" | "background";
    sources?: ("dom" | "background")[];
    modelReference?: true;
    dimensions?: { width: number; height: number };
    domContext?: AssetDomContext;
  }[] = [];
  let localBytes = 0;
  if (Array.isArray(item.urls)) {
    for (const raw of item.urls.slice(0, 200)) {
      if (typeof raw === "object" && raw !== null) {
        const { url, source, dimensions, sources, modelReference, domContext } =
          raw as Record<string, unknown>;
        if (
          typeof url === "string" &&
          (source === "dom" || source === "background") &&
          ((url.startsWith("data:") && url.length <= MAX_DATA_URL) ||
            isLocalBlobUrl(url)) &&
          localBytes + url.length <= MAX_LOCAL_TOTAL
        ) {
          const parsedDims = parseDimensions(dimensions);
          const parsedCtx = parseDomContext(domContext);
          locals.push({
            url,
            source,
            ...(Array.isArray(sources) &&
            sources.includes("dom") &&
            sources.includes("background")
              ? { sources: ["dom", "background"] }
              : {}),
            ...(source === "dom" &&
            modelReference === true &&
            isLocalBlobUrl(url)
              ? { modelReference: true }
              : {}),
            ...(parsedDims ? { dimensions: parsedDims } : {}),
            ...(parsedCtx ? { domContext: parsedCtx } : {}),
          });
          localBytes += url.length;
          continue;
        }
      }
      const parsed = parseDomImage(raw);
      if (parsed) urls.push(parsed);
    }
  }
  let total = 0;
  const svgHints: SvgHint[] = [];
  let remainingNodes = SVG_BUDGETS.maxNodeStylesPerScan;
  if (Array.isArray(item.svgs)) {
    for (const [index, raw] of item.svgs
      .slice(0, SVG_BUDGETS.maxInlineResults)
      .entries()) {
      if (typeof raw !== "string" || raw.length > MAX_INLINE_BYTES) continue;
      const size = new TextEncoder().encode(raw).length;
      if (size > MAX_INLINE_BYTES || total + size > MAX_INLINE_TOTAL) continue;
      svgs.push(raw);
      const hint = parseSvgHint(
        Array.isArray(item.svgHints) ? item.svgHints[index] : undefined,
      );
      if (hint.nodes) {
        hint.nodes = hint.nodes.slice(0, remainingNodes);
        remainingNodes -= hint.nodes.length;
      }
      svgHints.push(hint);
      total += size;
    }
  }
  const coverage = parseCoverage(item.coverage);
  return {
    urls,
    svgs,
    locals,
    ...(Array.isArray(item.media) ? { media: parseDomMedia(item.media) } : {}),
    ...(Array.isArray(item.svgHints) ? { svgHints } : {}),
    ...(coverage ? { coverage } : {}),
  };
}

/** Bounded, document-local exclusions; never a claim about a server's intent. */
export function parseSuppressedImageUrls(
  value: unknown,
  origin: string,
): string[] {
  if (!Array.isArray(value)) return [];
  const urls = new Set<string>();
  for (const raw of value.slice(0, 200)) {
    const item = parseDomImage({ url: raw, source: "dom" });
    if (item && new URL(item.url).origin !== origin) urls.add(item.url);
  }
  return [...urls];
}

export function isExternalSinglePixel(
  url: string,
  origin: string,
  dimensions?: { width: number; height: number },
): boolean {
  if (dimensions?.width !== 1 || dimensions.height !== 1) return false;
  try {
    const parsed = new URL(url);
    return (
      ["http:", "https:"].includes(parsed.protocol) && parsed.origin !== origin
    );
  } catch {
    return false;
  }
}

/** Unknown cross-origin HTTP references need some existing evidence before an
 * asset ID is allocated. A size is advisory, not content verification.
 * Same-origin dynamic endpoints remain available for explicit inspection.
 */
export function hasHttpAssetEvidence(
  url: string,
  origin: string | null,
  format?: AssetFormat | null,
  dimensions?: DomImage["dimensions"],
  observedSize?: number | null,
): boolean {
  return Boolean(
    (format && format !== "unknown") ||
      dimensions ||
      (typeof observedSize === "number" &&
        Number.isSafeInteger(observedSize) &&
        observedSize > 0) ||
      (origin && new URL(url).origin === origin),
  );
}

/** Match only the actual HTML/XHTML navigation URL, not a hostname or path. */
export function htmlDocumentUrl(href: unknown, mime: unknown): string | null {
  if (
    typeof href !== "string" ||
    (mime !== "text/html" && mime !== "application/xhtml+xml")
  )
    return null;
  return parseDomImage({ url: href, source: "dom" })?.url ?? null;
}
