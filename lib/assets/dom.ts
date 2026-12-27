import type { DeclaredImageCandidate } from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import { SVG_VISUAL_PROPERTIES } from "./svg/styles";
import { SVG_BUDGETS } from "./svg/types";

export * from "./dom-snapshot";
export { type DomMedia, mergeObservedMediaAsset } from "./media-discovery";

type ScanLimits = {
  maxInlineBytes: number;
  maxInlineTotalBytes: number;
  maxInlineResults: number;
  maxNodeStylesPerSvg: number;
  maxNodeStylesPerScan: number;
};

type ScanSelection = {
  images: boolean;
  media: boolean;
  models: boolean;
  fonts: boolean;
};

type RawDocumentUrl = {
  url: string;
  source: "dom" | "background";
  sources?: ("dom" | "background")[];
  observedSize?: number;
  modelReference?: true;
  dimensions?: { width: number; height: number };
  domContext?: AssetDomContext;
  declaredImage?: DeclaredImageCandidate;
  fontEvidence?: true;
};

type RawDocumentMedia = {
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
};

type RawSvgHint = {
  color: string;
  fill: string;
  stroke: string;
  reducedMotion: boolean;
  baseUri?: string;
  bounds?: number[];
  nodes?: unknown[];
};

type DocumentScanSnapshot = {
  urls: RawDocumentUrl[];
  media: RawDocumentMedia[];
  svgs: string[];
  svgHints: RawSvgHint[];
  svgAmbiguousIds: string[];
  origin: string;
  timeOrigin: number;
  href?: string;
  generation?: string | undefined;
  documentMime?: string;
  suppressedImageUrls?: string[];
  textureCandidates?: {
    url: string;
    source: string;
    observedSize: number | undefined;
  }[];
  coverage: {
    scannedElements: number;
    truncated: boolean;
    skippedCrossOriginFrames: number;
    skippedClosedShadow: number;
    sameOriginFrames?: number;
  };
};

// Single shared page-document scanner used by both legacy synchronous callers
// and Popup (via chrome.scripting.executeScript). Fixed, bundled, read-only,
// traversing top document, open shadow roots, and accessible same-origin frames.
// Treat its return value as untrusted. Only explicit progressive calls are async.
export function collectDocumentAssets(
  svgProperties: readonly string[],
  limits: ScanLimits,
  includeObservedHistory?: boolean,
  includeAdvancedHistory?: boolean,
  selected?: ScanSelection,
  progressive?: false,
): DocumentScanSnapshot;
export function collectDocumentAssets(
  svgProperties: readonly string[],
  limits: ScanLimits,
  includeObservedHistory: boolean | undefined,
  includeAdvancedHistory: boolean | undefined,
  selected: ScanSelection | undefined,
  progressive: true,
): Promise<DocumentScanSnapshot>;
export function collectDocumentAssets(
  svgProperties: readonly string[],
  limits: ScanLimits,
  includeObservedHistory = false,
  includeAdvancedHistory = includeObservedHistory,
  selected = { images: true, media: false, models: true, fonts: true },
  progressive = false,
): DocumentScanSnapshot | Promise<DocumentScanSnapshot> {
  const urls: RawDocumentUrl[] = [];
  const media: RawDocumentMedia[] = [];
  const svgs: string[] = [];
  const svgHints: RawSvgHint[] = [];
  const seenSvgs = new Set<string>();
  const svgIdCounts = new Map<string, number>();
  const urlIndex = new Map<string, number>();
  const documentUrls = new Set<string>();
  const pixelUrls = new Set<string>();
  const declaredImages = new Map<string, DeclaredImageCandidate>();
  const declaredContexts = new Map<string, AssetDomContext>();
  let declaredChars = 0;
  let bytes = 0;
  let localBytes = 0;
  let httpChars = 0;
  // Serialized scanner: mirror discovery-budget.ts without external closures.
  const maxCandidates = 4096;
  const maxScannedElements = progressive ? 24000 : 3000;
  const deadline = progressive ? performance.now() + 5000 : Infinity;
  let sliceStarted = progressive ? performance.now() : 0;
  function metadataFits(count: number, chars: number) {
    return (
      count <= maxCandidates &&
      chars <= 524288 &&
      count * 512 + chars * 2 <= 2097152
    );
  }
  const scanExhausted = () =>
    scannedElements >= maxScannedElements ||
    (progressive && performance.now() >= deadline);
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
      if (
        !metadataFits(urls.length + 1, httpChars) ||
        localBytes + value.length > 1048576
      ) {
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
          if (pixelUrls.size < 1000) pixelUrls.add(url.href);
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
      if (!metadataFits(urls.length + 1, httpChars + url.href.length)) {
        truncated = true;
        return;
      }
      httpChars += url.href.length;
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
        (!metadataFits(
          declaredImages.size + 1,
          declaredChars + url.href.length,
        ) ||
          declaredChars + url.href.length > 262144)
      ) {
        truncated = true;
        return;
      }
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
    if (!/image-set\(/i.test(value)) return;
    // A quoted image-set source is the first token of an option. Nested
    // strings (such as type("image/avif")) are not asset references.
    const functions: { imageSet: boolean; opening: boolean }[] = [];
    const tokens =
      /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([\w-]*)\(|([),])|\S/g;
    for (const [
      ,
      doubleQuoted,
      singleQuoted,
      fn,
      punctuation,
    ] of value.matchAll(tokens)) {
      const parent = functions.at(-1);
      if (punctuation === ")") {
        functions.pop();
        continue;
      }
      if (punctuation === ",") {
        if (parent?.imageSet) parent.opening = true;
        continue;
      }
      const url = doubleQuoted ?? singleQuoted;
      if (parent?.opening && url && !url.includes("\\"))
        add(url, "background", baseUri);
      if (parent) parent.opening = false;
      if (fn !== undefined) {
        const imageSet = /^(?:-webkit-)?image-set$/i.test(fn);
        functions.push({ imageSet, opening: imageSet });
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
  function* scanRoot(
    rootNode: Element | ShadowRoot,
    doc: Document,
    depth: number,
  ): Generator<void, void, unknown> {
    if (depth > 8 || visitedRoots.has(rootNode) || scanExhausted()) {
      if (depth > 8 || scanExhausted()) truncated = true;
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
      if (scanExhausted()) {
        truncated = true;
        break;
      }
      if (
        progressive &&
        (scannedElements % 128 === 127 || performance.now() - sliceStarted >= 8)
      ) {
        yield;
        sliceStarted = performance.now();
        if (scanExhausted()) {
          truncated = true;
          break;
        }
      }
      scannedElements += 1;
      const node = element as Element;
      const tag = node.localName;
      const isHtml = node.namespaceURI === "http://www.w3.org/1999/xhtml";
      if (selected.models && isHtml && tag === "model-viewer") {
        for (const name of ["environment-image", "skybox-image"]) {
          const lighting = node.getAttribute(name)?.trim();
          if (
            lighting &&
            lighting.length <= 8192 &&
            /\.hdr(?:[?#]|$)/i.test(lighting)
          )
            add(lighting, "dom", baseUri);
        }
        const source = node.getAttribute("src")?.trim();
        if (
          source &&
          source.length <= 8192 &&
          // Blob reads recheck the live reference in the top document only.
          ((source.startsWith("blob:") && node.getRootNode() === document) ||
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
        tag === "svg" &&
        !(node as SVGSVGElement).ownerSVGElement
      ) {
        const element = node as SVGSVGElement;
        for (const candidate of [
          element,
          ...element.querySelectorAll("[id]"),
        ].slice(0, 4096)) {
          const id = candidate.getAttribute("id");
          if (!id || !/^[\w.-]{1,128}$/.test(id)) continue;
          if (!svgIdCounts.has(id) && svgIdCounts.size >= 4096) continue;
          svgIdCounts.set(id, Math.min(2, (svgIdCounts.get(id) ?? 0) + 1));
        }
      }
      if (
        selected.images &&
        node.namespaceURI === "http://www.w3.org/2000/svg" &&
        (tag === "image" || tag === "use" || tag === "feImage")
      ) {
        const href =
          node.getAttribute("href") ??
          node.getAttributeNS("http://www.w3.org/1999/xlink", "href") ??
          node.getAttribute("xlink:href");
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
          const style = getComputedStyle(element);
          const svgDedupKey = `${code}\0${baseUri}\0${style.color}\0${style.fill}\0${style.stroke}`;
          if (!seenSvgs.has(svgDedupKey)) {
            const size = new TextEncoder().encode(code).length;
            if (
              size <= limits.maxInlineBytes &&
              bytes + size <= limits.maxInlineTotalBytes
            ) {
              seenSvgs.add(svgDedupKey);
              svgs.push(code);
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
                  if (count >= 12 || animation.playState !== "running")
                    continue;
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
                  const target = nodes.find(
                    (node) => node.index === targetIndex,
                  );
                  if (!target || target.motion.length >= 3) continue;
                  const timing = effect.getTiming();
                  if (
                    timing.direction !== "normal" ||
                    timing.easing !== "linear" ||
                    timing.delay !== 0 ||
                    timing.iterationStart !== 0 ||
                    animation.playbackRate !== 1 ||
                    typeof timing.duration !== "number" ||
                    timing.duration < 100 ||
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
                baseUri,
                ...(bounds ? { bounds } : {}),
                nodes,
              });
              bytes += size;
            }
          }
        }
      }
      if (selected.images) {
        backgrounds(node, null, baseUri);
        backgrounds(node, "::before", baseUri);
        backgrounds(node, "::after", baseUri);
        backgrounds(node, "::marker", baseUri);
      }
      if (node.shadowRoot) yield* scanRoot(node.shadowRoot, doc, depth + 1);
      if (isHtml && tag === "iframe") {
        try {
          const frameDoc = (node as HTMLIFrameElement).contentDocument;
          if (frameDoc?.documentElement) {
            if (
              frameDoc !== document &&
              frameDoc.location?.origin === location.origin &&
              frameTimingDocuments.size < 8 &&
              depth < 8 &&
              !scanExhausted()
            ) {
              frameTimingDocuments.add(frameDoc);
            }
            yield* scanRoot(frameDoc.documentElement, frameDoc, depth + 1);
          } else {
            skippedCrossOriginFrames += 1;
          }
        } catch {
          skippedCrossOriginFrames += 1;
        }
      }
      element = walker.nextNode();
    }
  }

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
    const snapshot: DocumentScanSnapshot = {
      urls,
      media,
      svgs,
      svgHints,
      svgAmbiguousIds: [...svgIdCounts]
        .filter(([, count]) => count > 1)
        .map(([id]) => id),
      origin: location.origin,
      timeOrigin: performance.timeOrigin,
      coverage: {
        scannedElements: 0,
        truncated: false,
        skippedCrossOriginFrames: 0,
        skippedClosedShadow: 0,
      },
    };
    return progressive ? Promise.resolve(snapshot) : snapshot;
  }
  function finishScan(): DocumentScanSnapshot {
    // Resource Timing provides URL metadata only. "img" is the only initiator
    // that proves image usage without guessing from arbitrary fetch requests.
    const topResourceEntries = performance
      .getEntriesByType("resource")
      .slice(-maxCandidates);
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
          .slice(-maxCandidates)
          .reverse();
        let accepted = 0;
        for (const entry of entries ?? []) {
          if (accepted >= 32) break;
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
            accepted += 1;
            frameResourceEntries.push(entry);
          }
        }
      } catch {
        // The frame may have navigated or no longer be accessible.
      }
    }
    const resourceEntries = [...topResourceEntries, ...frameResourceEntries];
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
          ["fetch", "xmlhttprequest", "link"].includes(
            resource.initiatorType,
          ) &&
          (!resource.responseStatus ||
            resource.responseStatus === 200 ||
            resource.responseStatus === 304);
        if (!observedFont && !sameOriginAdvanced && !observedExternalAdvanced)
          continue;
        if (font) {
          add(url.href, "dom", document.baseURI);
          const index = urlIndex.get(url.href);
          const item = index === undefined ? undefined : urls[index];
          if (item) {
            item.fontEvidence = true;
          }
        } else {
          add(url.href, "dom", document.baseURI);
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
          if (pixelUrls.size >= 1000) break;
          if (typeof url === "string" && url.length <= 8192) pixelUrls.add(url);
        }
      }
      const observed = observation?.urls;
      if (observed instanceof Set) {
        for (const url of observed) {
          if (typeof url === "string") {
            if (observation?.fontUrls?.has(url) && !selected.fonts) continue;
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
      if (selected.fonts && observation?.fontUrls instanceof Set) {
        for (const url of observation.fontUrls) {
          const index = urlIndex.get(url);
          const item = index === undefined ? undefined : urls[index];
          if (item) {
            item.fontEvidence = true;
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
      if (!metadataFits(urls.length + 1, httpChars + url.length)) {
        truncated = true;
        break;
      }
      httpChars += url.length;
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
      svgAmbiguousIds: [...svgIdCounts]
        .filter(([, count]) => count > 1)
        .map(([id]) => id),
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

  const traversal = scanRoot(root, document, 0);
  if (progressive) {
    return (async () => {
      for (const _ of traversal) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return finishScan();
    })();
  }
  while (!traversal.next().done) {
    // Legacy synchronous callers keep the original 3000-element bound.
  }
  return finishScan();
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
