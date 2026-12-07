import type {
  Asset,
  AssetClassification,
  AssetFormat,
  MediaStatus,
} from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import { classifyAssetMimeType } from "./classify";
import { classifyExtendedExtension } from "./extended-formats";
import { isLocalBlobUrl, MAX_DATA_URL, MAX_LOCAL_TOTAL } from "./local";
import { assetFilename } from "./resource";
import { parseSvgHint } from "./svg/resolver";
import { SVG_VISUAL_PROPERTIES } from "./svg/styles";
import { SVG_BUDGETS, type SvgHint } from "./svg/types";

export const MAX_INLINE_BYTES = SVG_BUDGETS.maxInlineBytes;
export const MAX_INLINE_TOTAL = SVG_BUDGETS.maxInlineTotalBytes;

export interface DomCoverage {
  scannedElements: number;
  truncated: boolean;
  skippedCrossOriginFrames: number;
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
) {
  const urls: {
    url: string;
    source: "dom" | "background";
    sources?: ("dom" | "background")[];
    observedSize?: number;
    modelReference?: true;
    dimensions?: { width: number; height: number };
    domContext?: AssetDomContext;
  }[] = [];
  const media: {
    url: string;
    type?: string;
    category?: "audio" | "video";
    duration?: number;
    poster?: string;
    observedSize?: number;
    status?: "protected" | "stream_or_blob";
    dimensions?: { width: number; height: number };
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
  let bytes = 0;
  let localBytes = 0;
  let svgNodeBudget = limits.maxNodeStylesPerScan;
  let scannedElements = 0;
  let truncated = false;
  let skippedCrossOriginFrames = 0;
  const skippedClosedShadow = 0;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const containerIds = new WeakMap<Element, string>();
  let nextContainerId = 0;
  const cleanText = (value: string | null | undefined, max: number) => {
    if (!value) return undefined;
    const collapsed = value.replace(/\s+/g, " ").trim();
    return collapsed ? collapsed.slice(0, max) : undefined;
  };
  const pageHeading =
    cleanText(document.querySelector("h1")?.textContent, 120) ??
    cleanText(document.title, 120);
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
      if (isHtml && tag === "model-viewer" && node.getRootNode() === document) {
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
      if (isHtml && tag === "img") {
        const image = node as HTMLImageElement;
        let candidateUrl =
          image.currentSrc ||
          (image.getAttribute("src")?.trim() ? image.src : "");
        if (!candidateUrl && /^\s*[^,\s]+/.test(image.srcset)) {
          candidateUrl = image.srcset.trim().split(/\s+/)[0] ?? "";
        }
        const domContext = extractDomContext(image);
        add(
          candidateUrl,
          "dom",
          baseUri,
          image.complete ? image.naturalWidth : 0,
          image.complete ? image.naturalHeight : 0,
          domContext,
        );
        if (image.getAttribute("src")?.trim() && image.src !== candidateUrl)
          add(image.src, "dom", baseUri, undefined, undefined, domContext);
      }
      if (
        isHtml &&
        tag === "source" &&
        node.parentElement?.localName === "picture"
      ) {
        const srcset = (node as HTMLSourceElement).srcset;
        // URLs can contain commas (notably Data URLs). Keep a bounded first
        // URL token and skip ambiguous comma-only lists.
        const first = srcset.trim().split(/\s+/)[0];
        if (first && (!first.includes(",") || first.startsWith("data:")))
          add(first, "dom", baseUri);
      }
      if (isHtml && (tag === "video" || tag === "audio")) {
        const video = node as HTMLMediaElement;
        if (video instanceof HTMLVideoElement && video.poster)
          add(
            video.poster,
            "dom",
            baseUri,
            undefined,
            undefined,
            extractDomContext(video, true),
          );
        const candidates = [
          { url: video.currentSrc || video.src, type: "" },
          ...Array.from(video.children)
            .slice(0, 12)
            .flatMap((child) =>
              child.localName === "source"
                ? [
                    {
                      url: (child as HTMLSourceElement).src,
                      type: (child as HTMLSourceElement).type,
                    },
                  ]
                : [],
            ),
        ];
        if (video.srcObject && !candidates.some(({ url }) => url)) {
          candidates.push({ url: "", type: "" });
        }
        for (const { url, type } of candidates) {
          if (media.length >= 50) {
            truncated = true;
            break;
          }
          if (url.length > 8192 || (!url && !video.srcObject)) continue;
          const status = video.mediaKeys
            ? ("protected" as const)
            : video.srcObject || url.startsWith("blob:")
              ? ("stream_or_blob" as const)
              : undefined;
          media.push({
            url,
            category: tag === "audio" ? "audio" : "video",
            ...(url === video.currentSrc &&
            Number.isFinite(video.duration) &&
            video.duration > 0
              ? { duration: video.duration }
              : {}),
            ...(type ? { type: type.slice(0, 128) } : {}),
            ...(url === video.currentSrc &&
            video instanceof HTMLVideoElement &&
            video.poster
              ? { poster: video.poster }
              : {}),
            ...(status ? { status } : {}),
            ...(video instanceof HTMLVideoElement &&
            video.videoWidth &&
            video.videoHeight
              ? {
                  dimensions: {
                    width: video.videoWidth,
                    height: video.videoHeight,
                  },
                }
              : {}),
          });
        }
      }
      if (
        node.namespaceURI === "http://www.w3.org/2000/svg" &&
        (tag === "image" || tag === "use" || tag === "feImage")
      ) {
        const href =
          node.getAttribute("href") ??
          node.getAttributeNS("http://www.w3.org/1999/xlink", "href");
        if (href && !href.startsWith("#")) add(href, "dom", baseUri);
      }
      if (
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
      backgrounds(node, null, baseUri);
      backgrounds(node, "::before", baseUri);
      backgrounds(node, "::after", baseUri);
      backgrounds(node, "::marker", baseUri);
      if (node.shadowRoot) scanRoot(node.shadowRoot, doc, depth + 1);
      if (isHtml && tag === "iframe") {
        try {
          const frameDoc = (node as HTMLIFrameElement).contentDocument;
          if (frameDoc?.documentElement) {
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
  const resourceEntries = performance.getEntriesByType("resource").slice(-1000);
  let advanced = 0;
  for (const entry of resourceEntries) {
    if (advanced >= 30) break;
    try {
      const url = new URL(entry.name);
      const resource = entry as PerformanceResourceTiming;
      const font = /\.(ttf|otf|woff2?)$/i.test(url.pathname);
      const observedFont =
        font &&
        ["css", "link", "font"].includes(resource.initiatorType) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304);
      const sameOriginAdvanced =
        includeAdvancedHistory &&
        url.origin === location.origin &&
        /\.(glb|gltf|ktx2|hdr|ttf|otf|woff2?)$/i.test(url.pathname) &&
        resource.responseStatus === 200;
      // Cross-origin timing can hide status/size without implying failure.
      // These are candidates, not validated resources.
      const observedExternalAdvanced =
        includeAdvancedHistory &&
        url.origin !== location.origin &&
        /\.(glb|gltf|ktx2|hdr)$/i.test(url.pathname) &&
        ["fetch", "xmlhttprequest", "link"].includes(resource.initiatorType) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304);
      if (!observedFont && !sameOriginAdvanced && !observedExternalAdvanced)
        continue;
      add(url.href, "dom", document.baseURI);
      advanced += 1;
    } catch {}
  }
  for (const entry of resourceEntries) {
    if ((entry as PerformanceResourceTiming).initiatorType === "img") {
      add(entry.name, "dom", document.baseURI);
    }
  }

  // Keep fetch/XHR raster candidates separate from the image catalog until
  // an inspected model provides an exact material reference.
  const textureCandidates = new Map<string, number | undefined>();
  let candidateChars = 0;
  if (includeAdvancedHistory) {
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
  if (includeAdvancedHistory) {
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
        urls: Set<string>;
        sizes?: Map<string, number>;
        imageDimensions?: Map<string, { width: number; height: number }>;
        pixelUrls?: Set<string>;
        media?: Map<string, (typeof media)[number]>;
      };
    };
    const observation = scope.__frillensQuickObservationV1;
    generation = observation?.generation;
    if (observation?.media instanceof Map) {
      media.unshift(...[...observation.media.values()].slice(0, 50));
    }
    if (observation?.pixelUrls instanceof Set) {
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
          const dimensions = observation?.imageDimensions?.get(url);
          add(
            url,
            "dom",
            document.baseURI,
            dimensions?.width,
            dimensions?.height,
          );
        }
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
  // Only attach timing metadata to discovered URLs; zero can mean withheld.
  for (const entry of resourceEntries) {
    const resource = entry as PerformanceResourceTiming;
    const size = resource.decodedBodySize;
    if (
      resource.responseStatus === 200 &&
      Number.isSafeInteger(size) &&
      size > 0
    ) {
      for (const item of media) {
        if (item.url === resource.name) item.observedSize = size;
      }
    }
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
  const classification =
    classifyAssetMimeType(
      Object.hasOwn(extensions, extension) ? (extensions[extension] ?? "") : "",
    ) ?? (extended?.category === "image" ? extended : null);
  const dimensions = parseDimensions(item.dimensions);
  const domContext = parseDomContext(item.domContext);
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
  if (typeof c.scannedElements !== "number") return undefined;
  return {
    scannedElements: Math.max(
      0,
      Math.min(10000, Math.trunc(c.scannedElements)),
    ),
    truncated: c.truncated === true,
    skippedCrossOriginFrames:
      typeof c.skippedCrossOriginFrames === "number"
        ? Math.max(0, Math.trunc(c.skippedCrossOriginFrames))
        : 0,
    skippedClosedShadow:
      typeof c.skippedClosedShadow === "number"
        ? Math.max(0, Math.trunc(c.skippedClosedShadow))
        : 0,
  };
}

export interface DomMedia {
  url: string;
  format: AssetFormat;
  category: "audio" | "video";
  duration?: number;
  poster?: string;
  observedSize?: number;
  status?: MediaStatus;
  dimensions?: { width: number; height: number };
}

export function mergeObservedMediaAsset(
  existing: Asset,
  item: DomMedia,
  observedSize: number | undefined,
): Asset {
  const manifest =
    existing.format === "unknown" &&
    (item.format === "hls" || item.format === "dash");
  return {
    ...existing,
    ...(item.duration ? { duration: item.duration } : {}),
    ...(item.dimensions ? { dimensions: item.dimensions } : {}),
    ...(item.poster ? { poster: item.poster } : {}),
    ...(observedSize && !manifest ? { observedSize } : {}),
    ...(manifest
      ? {
          format: item.format,
          name: assetFilename(new URL(item.url), item.format),
          mediaStatus: "stream_manifest" as const,
          readable: false,
        }
      : {}),
    ...(item.status === "protected" || existing.mediaStatus === "protected"
      ? {
          mediaStatus: "protected" as const,
          readable: false,
          status: "source_unavailable" as const,
        }
      : {}),
  };
}

function parseDomMedia(value: unknown): DomMedia[] {
  if (!Array.isArray(value)) return [];
  const results = new Map<string, DomMedia>();
  for (const item of value.slice(0, 100)) {
    if (!item || typeof item !== "object") continue;
    const {
      url: raw,
      type,
      status,
      dimensions,
      category,
      duration,
      poster,
      observedSize,
    } = item as Record<string, unknown>;
    if (typeof raw !== "string" || raw.length > 8192) continue;
    const url =
      parseDomImage({ url: raw, source: "dom" })?.url ??
      (isLocalBlobUrl(raw) ? raw : "");
    if (
      !url &&
      (raw || (status !== "stream_or_blob" && status !== "protected"))
    )
      continue;
    let path = "";
    if (url && !url.startsWith("blob:"))
      path = new URL(url).pathname.toLowerCase();
    const classification =
      typeof type === "string" && type.length <= 128
        ? classifyAssetMimeType(type)
        : null;
    const extension = path.split(".").pop() ?? "";
    const formats: Record<string, AssetFormat> = {
      mp3: "mp3",
      wav: "wav",
      m4a: "m4a",
      ogg: "ogg",
      opus: "ogg",
      flac: "flac",
      mp4: "mp4",
      webm: "webm",
      mov: "mov",
      m3u8: "hls",
      mpd: "dash",
    };
    const format =
      classification?.category === "video" ||
      classification?.category === "audio"
        ? classification.format
        : ((Object.hasOwn(formats, extension)
            ? formats[extension]
            : undefined) ??
          classifyExtendedExtension(extension)?.format ??
          "unknown");
    const mediaStatus =
      status === "protected"
        ? "protected"
        : format === "hls" || format === "dash"
          ? "stream_manifest"
          : status === "stream_or_blob" || !url || url.startsWith("blob:")
            ? "stream_or_blob"
            : undefined;
    const current = results.get(url);
    if (!current && results.size >= 50) continue;
    if (
      current?.status === "protected" ||
      (current &&
        mediaStatus !== "protected" &&
        (format === "unknown" ||
          (current.status === "stream_manifest" &&
            mediaStatus !== "stream_manifest")))
    )
      continue;
    const dims = parseDimensions(dimensions);
    const posterUrl =
      typeof poster === "string"
        ? parseDomImage({ url: poster, source: "dom" })?.url
        : undefined;
    results.set(url, {
      ...current,
      url,
      format,
      category:
        classification?.category === "audio" ||
        category === "audio" ||
        ["mp3", "wav", "m4a", "ogg", "flac"].includes(format)
          ? "audio"
          : "video",
      ...(typeof duration === "number" &&
      Number.isFinite(duration) &&
      duration > 0 &&
      duration <= 86400
        ? { duration }
        : {}),
      ...(posterUrl ? { poster: posterUrl } : {}),
      ...(typeof observedSize === "number" &&
      Number.isSafeInteger(observedSize) &&
      observedSize > 0
        ? { observedSize }
        : {}),
      ...(mediaStatus ? { status: mediaStatus } : {}),
      ...(dims ? { dimensions: dims } : {}),
    });
  }
  return [...results.values()];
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
