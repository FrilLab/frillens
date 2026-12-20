// This function is serialized by chrome.scripting.executeScript. Keep it
// self-contained, in the isolated world, and never read response bodies here.
export function quickObserver(
  action: "start" | "stop",
  expectedOrigin: string,
  selected = { images: true, media: false, models: true, fonts: true },
): boolean {
  if (location.origin !== expectedOrigin) return false;
  type Observation = {
    generation: string;
    selectionKey?: string;
    urls: Set<string>;
    locals: Set<string>;
    svgs: Map<
      string,
      {
        code: string;
        count: number;
        ids: string[];
        hint: {
          color?: string;
          fill?: string;
          stroke?: string;
          baseUri?: string;
        };
      }
    >;
    svgAmbiguousIds: string[];
    sizes: Map<string, number>;
    textureCandidates: Map<string, number | undefined>;
    pixelUrls: Set<string>;
    imageDimensions: Map<string, { width: number; height: number }>;
    declaredImages: Map<string, { width?: number; density?: number }>;
    fontUrls: Set<string>;
    limitReached: boolean;
    scanning: boolean;
    // Logically separate collectors share this observation's lifetime.
    cleanups: Set<() => void>;
    stop: () => void;
  };
  const scope = globalThis as typeof globalThis & {
    __frillensQuickObservationV1?: Observation;
  };
  const existing = scope.__frillensQuickObservationV1;
  if (action === "stop") {
    existing?.stop();
    return true;
  }
  // Canonical order-independent key (chrome.scripting.executeScript sorts object keys).
  const selectionKey = `${selected.images ? 1 : 0}0${selected.models ? 1 : 0}${selected.fonts ? 1 : 0}`;
  if (existing?.selectionKey === selectionKey) return true;
  existing?.stop();

  const urls = new Set<string>();
  const locals = new Set<string>();
  let localBytes = 0;
  const svgs = new Map<
    string,
    {
      code: string;
      count: number;
      ids: string[];
      hint: {
        color?: string;
        fill?: string;
        stroke?: string;
        baseUri?: string;
      };
    }
  >();
  let scanSvgBytes = 0;
  let scanSvgs: typeof svgs | undefined;
  const svgAmbiguousIds: string[] = [];
  const sizes = new Map<string, number>();
  const textureCandidates = new Map<string, number | undefined>();
  let textureCandidateChars = 0;
  const pixelUrls = new Set<string>();
  const imageDimensions = new Map<string, { width: number; height: number }>();
  const declaredImages = new Map<
    string,
    { width?: number; density?: number }
  >();
  let declaredChars = 0;
  let retained = 0;
  // Serialized observer: mirror the bounded discovery metadata policy.
  const maxCandidates = 4096;
  function metadataFits(count: number, chars: number) {
    return (
      count <= maxCandidates &&
      chars <= 524288 &&
      count * 512 + chars * 2 <= 2097152
    );
  }
  const fontUrls = new Set<string>();
  const cleanups = new Set<() => void>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let performanceObserver: PerformanceObserver | undefined;
  let mutationObserver: MutationObserver | undefined;

  function add(value: string) {
    if (stopped || !value.trim() || value.length > 8192) return;
    try {
      const url = new URL(value, document.baseURI);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      ) {
        return;
      }
      url.hash = "";
      if (
        document.contentType === "text/html" ||
        document.contentType === "application/xhtml+xml"
      ) {
        const page = new URL(location.href);
        page.hash = "";
        if (page.href === url.href) return;
      }
      if (pixelUrls.has(url.href) || urls.has(url.href)) return;
      if (!metadataFits(urls.size + 1, retained + url.href.length)) {
        observation.limitReached = true;
        return;
      }
      urls.add(url.href);
      retained += url.href.length;
      if (declaredImages.delete(url.href)) declaredChars -= url.href.length;
    } catch {}
  }

  function http(value: string): string | undefined {
    if (!value || value.length > 8192) return undefined;
    try {
      const url = new URL(value, document.baseURI);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      )
        return undefined;
      url.hash = "";
      return url.href;
    } catch {
      return undefined;
    }
  }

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
    hint: { width?: number; density?: number } = {},
  ) {
    const url = http(value);
    if (!url || value.startsWith("#") || urls.has(url) || pixelUrls.has(url))
      return;
    const page = new URL(location.href);
    page.hash = "";
    if (url === page.href || url.length > 8192) return;
    const previous = declaredImages.get(url);
    if (
      !previous &&
      (!metadataFits(declaredImages.size + 1, declaredChars + url.length) ||
        declaredChars + url.length > 262144)
    ) {
      observation.limitReached = true;
      return;
    }
    if (!previous) declaredChars += url.length;
    const width = Math.max(previous?.width ?? 0, hint.width ?? 0);
    const density = Math.max(previous?.density ?? 0, hint.density ?? 0);
    declaredImages.set(url, {
      ...(width ? { width } : {}),
      ...(density ? { density } : {}),
    });
  }

  function addLocal(value: string) {
    if (stopped || !value) return;
    if (locals.has(value)) return;
    if (value.startsWith("data:")) {
      if (value.length > 131072 || localBytes + value.length > 1048576) return;
      locals.add(value);
      localBytes += value.length;
      return;
    }
    if (value.startsWith("blob:") && value.length <= 512) {
      try {
        const parsed = new URL(value);
        if (
          parsed.protocol === "blob:" &&
          parsed.origin === location.origin &&
          /^blob:https?:\/\/[^/?#]+\/[0-9a-f-]{36}$/i.test(value) &&
          localBytes + value.length <= 1048576
        ) {
          locals.add(value);
          localBytes += value.length;
        }
      } catch {}
    }
  }

  function addInlineSvg(node: Element) {
    if (stopped || typeof XMLSerializer === "undefined") return;
    if ((node as { ownerSVGElement?: Element | null }).ownerSVGElement) return;
    if (!scanSvgs) return;
    try {
      const code = new XMLSerializer().serializeToString(node);
      if (code.length > 256 * 1024) return;
      const baseUri = node.ownerDocument?.baseURI || document.baseURI;
      const computed =
        typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
      const color = computed?.color || undefined;
      const fill = computed?.fill || undefined;
      const stroke = computed?.stroke || undefined;
      const key = `${code}\0${baseUri}\0${color ?? ""}\0${fill ?? ""}\0${stroke ?? ""}`;
      const previous = scanSvgs.get(key);
      if (previous) {
        previous.count += 1;
        return;
      }
      if (scanSvgs.size >= 60 || scanSvgBytes + code.length > 2 * 1024 * 1024)
        return;
      const hint = {
        ...(color ? { color } : {}),
        ...(fill ? { fill } : {}),
        ...(stroke ? { stroke } : {}),
        ...(baseUri ? { baseUri } : {}),
      };
      const ids: string[] = [];
      for (const element of [node, ...node.querySelectorAll("[id]")].slice(
        0,
        4096,
      )) {
        const id = element.getAttribute("id");
        if (id && /^[\w.-]{1,128}$/.test(id)) ids.push(id);
      }
      scanSvgBytes += code.length;
      scanSvgs.set(key, {
        code,
        count: 1,
        ids,
        hint,
      });
    } catch {}
  }

  function addImage(node: HTMLImageElement) {
    const rawAttr = node.getAttribute("src")?.trim() ?? "";
    const fallback = rawAttr ? node.src : "";
    const rawCurrent = node.currentSrc || fallback || rawAttr;
    if (rawCurrent.startsWith("data:") || rawCurrent.startsWith("blob:")) {
      addLocal(rawCurrent);
      return;
    }
    const current = http(rawCurrent);
    const width = node.naturalWidth;
    const height = node.naturalHeight;
    if (current && node.complete && width > 0 && height > 0) {
      if (
        new URL(current).origin !== expectedOrigin &&
        width === 1 &&
        height === 1
      ) {
        if (pixelUrls.size < 1000) pixelUrls.add(current);
        if (urls.delete(current)) retained -= current.length;
        sizes.delete(current);
        imageDimensions.delete(current);
        if (declaredImages.delete(current)) declaredChars -= current.length;
      } else {
        pixelUrls.delete(current);
        add(current);
        if (urls.has(current)) imageDimensions.set(current, { width, height });
      }
    } else if (current) {
      if (
        node.getAttribute("loading") === "lazy" ||
        (!node.currentSrc && Boolean(node.srcset))
      )
        declareImage(current);
      else add(current);
    }
    if (fallback && http(fallback) !== current) declareImage(fallback);
    for (const { url, ...hint } of declaredImageSources(node)) {
      declareImage(url, hint);
    }
  }

  type WalkFrame = { walker: TreeWalker; node: Node | null; depth: number };
  const walk: WalkFrame[] = [];
  let rescanRequested = false;

  function pushRoot(root: Element | ShadowRoot, depth: number) {
    if (depth > 8) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    walk.push({
      walker,
      node: root.nodeType === 1 ? walker.currentNode : walker.nextNode(),
      depth,
    });
  }

  function scan() {
    timer = undefined;
    if (stopped || !document.documentElement || !selected.images) return;
    if (!walk.length) {
      rescanRequested = false;
      scanSvgs = new Map();
      scanSvgBytes = 0;
      pushRoot(document.documentElement, 0);
    }
    let scanned = 0;
    while (walk.length && scanned < 3000) {
      const frame = walk[walk.length - 1];
      if (!frame) break;
      const node = frame.node;
      if (!node) {
        walk.pop();
        continue;
      }
      frame.node = frame.walker.nextNode();
      scanned++;
      if (node instanceof HTMLImageElement) addImage(node);
      if (
        node instanceof Element &&
        node.localName === "source" &&
        node.parentElement?.localName === "picture"
      ) {
        for (const { url, ...hint } of declaredImageSources(node)) {
          declareImage(url, hint);
        }
      }
      if (node instanceof HTMLVideoElement) add(node.poster);
      if (
        node instanceof Element &&
        node.namespaceURI === "http://www.w3.org/2000/svg"
      ) {
        const tag = node.localName;
        if (tag === "use" || tag === "image" || tag === "feImage") {
          const href =
            node.getAttribute("href") ??
            node.getAttributeNS("http://www.w3.org/1999/xlink", "href") ??
            node.getAttribute("xlink:href");
          if (href && !href.startsWith("#")) {
            if (href.startsWith("data:") || href.startsWith("blob:")) {
              addLocal(href);
            } else {
              add(href);
            }
          }
        } else if (tag === "svg") {
          addInlineSvg(node);
        }
      }
      if (node instanceof Element && node.shadowRoot) {
        pushRoot(node.shadowRoot, frame.depth + 1);
      }
    }
    observation.scanning = walk.length > 0;
    if (observation.scanning) timer = setTimeout(scan, 25);
    else {
      if (scanSvgs) {
        svgs.clear();
        const idCounts = new Map<string, number>();
        for (const [key, entry] of scanSvgs) {
          svgs.set(key, entry);
          for (const id of entry.ids) {
            idCounts.set(id, (idCounts.get(id) ?? 0) + entry.count);
          }
        }
        svgAmbiguousIds.splice(
          0,
          svgAmbiguousIds.length,
          ...[...idCounts]
            .filter(([, count]) => count > 1)
            .map(([id]) => id)
            .slice(0, 4096),
        );
        scanSvgs = undefined;
      }
      if (rescanRequested) timer = setTimeout(scan, 1000);
    }
  }

  function schedule(records?: MutationRecord[]) {
    if (stopped) return;
    if (
      records &&
      !records.some((record) => {
        if (record.type === "childList") return true;
        const target =
          record.target instanceof Element
            ? record.target
            : record.target.parentElement;
        if (!target) return false;
        if (record.type === "characterData") {
          return (
            target.localName === "style" ||
            target.namespaceURI === "http://www.w3.org/2000/svg" ||
            target.closest("svg") !== null
          );
        }
        const attribute = record.attributeName?.toLowerCase() ?? "";
        if (
          [
            "src",
            "srcset",
            "href",
            "xlink:href",
            "poster",
            "loading",
            "sizes",
            "media",
            "type",
            "data-src",
            "data-lazy-src",
            "data-original",
            "data-original-src",
            "data-full-src",
            "data-large-src",
            "data-srcset",
            "data-lazy-srcset",
            "data-original-srcset",
          ].includes(attribute)
        ) {
          return true;
        }
        return (
          attribute === "class" ||
          attribute === "style" ||
          target.namespaceURI === "http://www.w3.org/2000/svg" ||
          target.closest("svg") !== null ||
          target.querySelector("svg") !== null
        );
      })
    ) {
      return;
    }
    if (walk.length) rescanRequested = true;
    if (timer === undefined) timer = setTimeout(scan, 1000);
  }

  function loaded(event: Event) {
    if (event.target instanceof HTMLImageElement) {
      if (selected.images) addImage(event.target);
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

  function observeEntries(entries: PerformanceEntry[]) {
    const fontRefs = selected.fonts
      ? fontReferences(document)
      : new Set<string>();
    for (const entry of entries.slice(-maxCandidates)) {
      if (entry.entryType !== "resource") continue;
      const resource = entry as PerformanceResourceTiming;
      const href = http(resource.name);
      if (
        selected.models &&
        href &&
        ["fetch", "xmlhttprequest"].includes(resource.initiatorType) &&
        /\.(png|jpe?g|webp|ktx2)$/i.test(new URL(href).pathname) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304) &&
        (textureCandidates.has(href) ||
          (textureCandidates.size < 100 &&
            textureCandidateChars + href.length <= 262144))
      ) {
        if (!textureCandidates.has(href)) textureCandidateChars += href.length;
        const size = resource.decodedBodySize;
        textureCandidates.set(
          href,
          Number.isSafeInteger(size) && size > 0 ? size : undefined,
        );
      }
      const observedFont =
        selected.fonts &&
        href !== undefined &&
        fontTiming(resource, new URL(href), fontRefs) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304);
      const observedExternalAdvanced =
        selected.models &&
        href !== undefined &&
        new URL(href).origin !== expectedOrigin &&
        /\.(glb|gltf|ktx2|hdr)$/i.test(new URL(href).pathname) &&
        ["fetch", "xmlhttprequest", "link"].includes(resource.initiatorType) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304);
      const isAdvanced =
        observedFont ||
        observedExternalAdvanced ||
        (resource.responseStatus === 200 &&
          href !== undefined &&
          new URL(href).origin === expectedOrigin &&
          ((selected.models &&
            /\.(glb|gltf|ktx2|hdr)$/i.test(new URL(href).pathname)) ||
            (selected.fonts &&
              /\.(ttf|otf|woff2?)$/i.test(new URL(href).pathname))));
      if (observedFont) {
        add(href);
        if (urls.has(href)) fontUrls.add(href);
      } else if (
        !isAdvanced &&
        (!selected.images || resource.initiatorType !== "img") &&
        (!href || !urls.has(href))
      )
        continue;
      if (
        resource.responseStatus &&
        resource.responseStatus !== 200 &&
        resource.responseStatus !== 304
      )
        continue;
      add(resource.name);
      const size = resource.decodedBodySize;
      if (!Number.isSafeInteger(size) || size <= 0) continue;
      try {
        const url = new URL(resource.name);
        url.hash = "";
        if (urls.has(url.href)) sizes.set(url.href, size);
      } catch {}
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (expiry !== undefined) clearTimeout(expiry);
    mutationObserver?.disconnect();
    performanceObserver?.disconnect();
    document.removeEventListener("load", loaded, true);
    window.removeEventListener("pagehide", stop);
    urls.clear();
    locals.clear();
    svgs.clear();
    scanSvgs?.clear();
    sizes.clear();
    textureCandidates.clear();
    pixelUrls.clear();
    imageDimensions.clear();
    declaredImages.clear();
    fontUrls.clear();
    walk.length = 0;
    for (const cleanup of [...cleanups]) cleanup();
    cleanups.clear();
    if (scope.__frillensQuickObservationV1 === observation) {
      delete scope.__frillensQuickObservationV1;
    }
  }

  const generation = Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const observation = {
    generation,
    selectionKey,
    urls,
    locals,
    svgs,
    svgAmbiguousIds,
    sizes,
    textureCandidates,
    pixelUrls,
    imageDimensions,
    declaredImages,
    fontUrls,
    limitReached: false,
    scanning: false,
    cleanups,
    stop,
  };
  scope.__frillensQuickObservationV1 = observation;
  try {
    // Observe current and subsequent image URL metadata only.
    scan();
    if (selected.images) document.addEventListener("load", loaded, true);
    window.addEventListener("pagehide", stop, { once: true });
    if (selected.images) {
      mutationObserver = new MutationObserver(schedule);
      mutationObserver.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    }
    try {
      observeEntries(performance.getEntriesByType("resource"));
      performanceObserver = new PerformanceObserver((list) => {
        observeEntries(list.getEntries());
      });
      performanceObserver.observe({ type: "resource", buffered: true });
    } catch {
      performanceObserver?.disconnect();
    }
    // Bound each observation window even if the extension is reloaded or
    // disabled. Reopening an enabled popup starts a new window if needed.
    expiry = setTimeout(stop, 30 * 60 * 1000);
    return true;
  } catch {
    stop();
    return false;
  }
}

/** Read only the active isolated observer's bounded URL metadata. */
export function quickMediaSnapshot(
  expectedOrigin: string,
  knownUrls: string[] = [],
) {
  if (location.origin !== expectedOrigin) return null;
  const scope = globalThis as typeof globalThis & {
    __frillensQuickObservationV1?: {
      generation?: string;
      urls?: Set<string>;
      locals?: Set<string>;
      svgs?: Map<
        string,
        {
          code: string;
          count: number;
          ids: string[];
          hint: {
            color?: string;
            fill?: string;
            stroke?: string;
            baseUri?: string;
          };
        }
      >;
      svgAmbiguousIds?: string[];
      sizes?: Map<string, number>;
      textureCandidates?: Map<string, number | undefined>;
      pixelUrls?: Set<string>;
      imageDimensions?: Map<string, { width: number; height: number }>;
      declaredImages?: Map<string, { width?: number; density?: number }>;
      fontUrls?: Set<string>;
      limitReached?: boolean;
      scanning?: boolean;
    };
  };
  const observation = scope.__frillensQuickObservationV1;
  if (!observation || !(observation.urls instanceof Set)) return null;
  const maxCandidates = 4096;
  const known = new Set(knownUrls.slice(0, maxCandidates));
  const sizeUpdates = new Map<string, number>();
  for (const entry of performance
    .getEntriesByType("resource")
    .slice(-maxCandidates)) {
    const resource = entry as PerformanceResourceTiming;
    if (
      resource.responseStatus &&
      resource.responseStatus !== 200 &&
      resource.responseStatus !== 304
    )
      continue;
    const size = resource.decodedBodySize;
    if (!Number.isSafeInteger(size) || size <= 0) continue;
    try {
      const url = new URL(entry.name);
      url.hash = "";
      if (known.has(url.href)) sizeUpdates.set(url.href, size);
    } catch {}
  }
  const actual = [...observation.urls].slice(0, maxCandidates);
  let chars = actual.reduce((sum, url) => sum + url.length, 0);
  const declared: {
    url: string;
    source: "dom";
    declaredImage: { width?: number; density?: number };
  }[] = [];
  let limitReached = observation.limitReached === true;
  for (const [url, declaredImage] of observation.declaredImages ?? []) {
    if (observation.urls.has(url)) continue;
    const count = actual.length + declared.length + 1;
    const nextChars = chars + url.length;
    if (
      count > maxCandidates ||
      nextChars > 524288 ||
      count * 512 + nextChars * 2 > 2097152
    ) {
      limitReached = true;
      continue;
    }
    chars = nextChars;
    declared.push({ url, source: "dom", declaredImage });
  }
  return {
    origin: location.origin,
    href: location.href,
    generation: observation.generation,
    limitReached,
    scanning: observation.scanning === true,
    textureCandidates: [...(observation.textureCandidates ?? [])].map(
      ([url, observedSize]) => ({ url, source: "dom", observedSize }),
    ),
    sizeUpdates: [...sizeUpdates].map(([url, observedSize]) => ({
      url,
      observedSize,
    })),
    urls: [
      ...actual.map((url) => ({
        url,
        source: "dom",
        observedSize: observation.sizes?.get(url),
        ...(observation.fontUrls?.has(url) ? { fontEvidence: true } : {}),
        ...(observation.imageDimensions?.has(url)
          ? { dimensions: observation.imageDimensions.get(url) }
          : {}),
      })),
      ...[...(observation.locals ?? [])].map((url) => ({
        url,
        source: "dom",
      })),
      ...declared,
    ],
    ...(observation.svgs?.size
      ? {
          svgs: [...observation.svgs.values()].map((entry) => entry.code),
          svgHints: [...observation.svgs.values()].map((entry) => entry.hint),
          svgAmbiguousIds: observation.svgAmbiguousIds ?? [],
        }
      : {}),
    ...(observation.pixelUrls?.size
      ? {
          suppressedImageUrls: [...observation.pixelUrls].slice(0, 1000),
        }
      : {}),
    media: [],
  };
}

// Scope proof only, used by the service worker. No asset data crosses this call.
export function quickDocumentIdentity(expectedOrigin: string) {
  if (location.origin !== expectedOrigin) return null;
  const scope = globalThis as typeof globalThis & {
    __frillensQuickObservationV1?: { generation?: string };
  };
  return {
    generation: scope.__frillensQuickObservationV1?.generation,
    href: location.href,
  };
}
