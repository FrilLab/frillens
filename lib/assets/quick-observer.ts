// This function is serialized by chrome.scripting.executeScript. Keep it
// self-contained, in the isolated world, and never read response bodies here.
export function quickObserver(
  action: "start" | "stop",
  expectedOrigin: string,
  selected = { images: true, media: false, models: true, fonts: true },
): boolean {
  if (location.origin !== expectedOrigin) return false;
  selected = { ...selected, media: false };
  type Observation = {
    generation: string;
    selectionKey?: string;
    urls: Set<string>;
    sizes: Map<string, number>;
    textureCandidates: Map<string, number | undefined>;
    pixelUrls: Set<string>;
    imageDimensions: Map<string, { width: number; height: number }>;
    media: Map<
      string,
      {
        url: string;
        elementId?: string;
        category: "audio" | "video";
        type?: string;
        duration?: number;
        status?: "protected" | "stream_or_blob" | "unresolved_stream";
        poster?: string;
        dimensions?: { width: number; height: number };
        observedSize?: number;
        isMediaStream?: boolean;
        isSrcObject?: boolean;
        httpStatus?: number;
      }
    >;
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
  const sizes = new Map<string, number>();
  const textureCandidates = new Map<string, number | undefined>();
  let textureCandidateChars = 0;
  const pixelUrls = new Set<string>();
  const imageDimensions = new Map<string, { width: number; height: number }>();
  const media: Observation["media"] = new Map();
  const manifestUrls = new Set<string>();
  const elementIds = new WeakMap<HTMLMediaElement, string>();
  let nextElementId = 0;
  let protectedMediaSeen = false;
  let mediaRetained = 0;
  let retained = 0;
  const advanced = new Set<string>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let performanceObserver: PerformanceObserver | undefined;
  let mutationObserver: MutationObserver | undefined;

  function add(value: string) {
    if (stopped || urls.size >= 200 || !value.trim() || value.length > 8192)
      return;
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
      if (
        pixelUrls.has(url.href) ||
        urls.has(url.href) ||
        retained + url.href.length > 524288
      )
        return;
      urls.add(url.href);
      retained += url.href.length;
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

  function blob(value: string): string | undefined {
    if (!value || value.length > 8192 || !value.startsWith("blob:"))
      return undefined;
    try {
      const url = new URL(value);
      if (url.protocol !== "blob:" || url.origin !== expectedOrigin)
        return undefined;
      url.hash = "";
      return url.href;
    } catch {
      return undefined;
    }
  }

  function progressiveMediaMime(contentType: unknown): string | undefined {
    const mime =
      typeof contentType === "string" && contentType.length <= 128
        ? contentType.split(";", 1)[0]?.trim().toLowerCase()
        : undefined;
    if (!mime) return undefined;
    if (
      mime === "video/mp2t" ||
      mime === "video/iso.segment" ||
      mime === "audio/iso.segment" ||
      mime === "audio/mpegurl" ||
      mime === "audio/x-mpegurl"
    ) {
      return undefined;
    }
    if (mime.startsWith("video/") || mime.startsWith("audio/")) return mime;
    return undefined;
  }

  // There is no reliable player-to-manifest association for blob/MSE
  // sources. Conservatively block observed manifests when EME is seen.
  function markProtectedManifests() {
    protectedMediaSeen = true;
    for (const url of manifestUrls) {
      const item = media.get(url);
      if (item) item.status = "protected";
    }
  }

  function manifestType(url: string, contentType: unknown): string | undefined {
    const mime =
      typeof contentType === "string" && contentType.length <= 128
        ? contentType.split(";", 1)[0]?.trim().toLowerCase()
        : undefined;
    switch (mime) {
      case "application/vnd.apple.mpegurl":
      case "application/x-mpegurl":
      case "audio/mpegurl":
      case "audio/x-mpegurl":
        return "application/vnd.apple.mpegurl";
      case "application/dash+xml":
        return mime;
      case "application/xml": {
        // Chromium Resource Timing minimizes `application/dash+xml` to `application/xml`.
        // Admit only extensionless URLs with explicit DASH/manifest path tokens;
        // never admit generic XML/RSS/Atom/SVG/API documents.
        const xmlPath = new URL(url).pathname.toLowerCase();
        if (
          !/\.(?:xml|rss|atom|svg|xhtml|xsl|xslt|wsdl)$/i.test(xmlPath) &&
          /(?:^|[/. _-])(?:dash|mpd|manifest)(?:$|[/. _-])/i.test(xmlPath)
        ) {
          return "application/dash+xml";
        }
        return undefined;
      }
      case "video/mp2t":
      case "video/iso.segment":
      case "audio/iso.segment":
      case "application/json":
      case "text/html":
      case "application/xhtml+xml":
      case "text/javascript":
      case "application/javascript":
      case "text/css":
        return undefined;
    }
    if (mime && (mime.startsWith("image/") || mime.startsWith("font/"))) {
      return undefined;
    }
    const path = new URL(url).pathname;
    if (/\.m3u8$/i.test(path)) return "application/vnd.apple.mpegurl";
    if (/\.mpd$/i.test(path)) return "application/dash+xml";
    return undefined;
  }

  function elementIdentity(node: HTMLMediaElement): string {
    const existingId = elementIds.get(node);
    if (existingId) return existingId;
    const assigned = `srcobj-${++nextElementId}`;
    elementIds.set(node, assigned);
    return assigned;
  }

  function addMedia(node: HTMLMediaElement) {
    if (stopped || !selected.media) return;
    if (node.mediaKeys) markProtectedManifests();
    const video = node instanceof HTMLVideoElement ? node : null;
    const poster = video ? http(video.poster) : undefined;
    if (node.srcObject) {
      const elementId = elementIdentity(node);
      const key = `element:${elementId}`;
      const previous = media.get(key);
      if (!previous && media.size >= 50) return;
      const isMediaStream =
        typeof MediaStream !== "undefined" &&
        node.srcObject instanceof MediaStream;
      media.set(key, {
        ...previous,
        url: "",
        elementId,
        category: video ? "video" : "audio",
        isSrcObject: true,
        ...(isMediaStream ? { isMediaStream: true } : {}),
        status:
          previous?.status === "protected" || node.mediaKeys
            ? "protected"
            : "unresolved_stream",
        ...(Number.isFinite(node.duration) && node.duration > 0
          ? { duration: node.duration }
          : {}),
        ...(poster ? { poster } : {}),
        ...(video?.videoWidth && video.videoHeight
          ? {
              dimensions: {
                width: video.videoWidth,
                height: video.videoHeight,
              },
            }
          : {}),
      });
      return;
    }
    const rawCurrent =
      node.currentSrc || (node.getAttribute("src")?.trim() ? node.src : "");
    const current = http(rawCurrent) ?? blob(rawCurrent);
    const candidates = [
      { url: node.currentSrc || node.src, type: "" },
      ...Array.from(node.children)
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
    for (const candidate of candidates) {
      const url = http(candidate.url) ?? blob(candidate.url);
      if (!url) continue;
      const previous = media.get(url);
      if (
        !previous &&
        (media.size >= 50 || mediaRetained + url.length > 131072)
      )
        continue;
      if (!previous) mediaRetained += url.length;
      const isBlob = url.startsWith("blob:");
      const isLiveMse =
        isBlob && !Number.isFinite(node.duration) && node.readyState > 0;
      const status =
        previous?.status === "protected" || node.mediaKeys
          ? ("protected" as const)
          : previous?.status === "unresolved_stream" || isLiveMse
            ? ("unresolved_stream" as const)
            : isBlob
              ? ("stream_or_blob" as const)
              : previous?.status;
      media.set(url, {
        ...previous,
        url,
        category: video ? "video" : "audio",
        ...(candidate.type && !manifestUrls.has(url)
          ? { type: candidate.type.slice(0, 128) }
          : {}),
        ...(status ? { status } : {}),
        ...(url === current &&
        Number.isFinite(node.duration) &&
        node.duration > 0
          ? { duration: node.duration }
          : {}),
        ...(url === current && poster ? { poster } : {}),
        ...(url === current && video?.videoWidth && video.videoHeight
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

  function addImage(node: HTMLImageElement) {
    const current = http(node.currentSrc || node.src);
    const width = node.naturalWidth;
    const height = node.naturalHeight;
    if (current && node.complete && width > 0 && height > 0) {
      if (
        new URL(current).origin !== expectedOrigin &&
        width === 1 &&
        height === 1
      ) {
        if (pixelUrls.size < 200) pixelUrls.add(current);
        if (urls.delete(current)) retained -= current.length;
        sizes.delete(current);
        imageDimensions.delete(current);
      } else {
        pixelUrls.delete(current);
        add(current);
        if (urls.has(current)) imageDimensions.set(current, { width, height });
      }
    } else if (current) {
      add(current);
    }
    // A srcset fallback is a separate candidate; its dimensions are unknown.
    const fallback = node.getAttribute("src")?.trim()
      ? http(node.src)
      : undefined;
    if (fallback && fallback !== current) add(fallback);
  }

  function scan() {
    timer = undefined;
    if (
      stopped ||
      !document.documentElement ||
      (!selected.images && !selected.media)
    )
      return;
    let scanned = 0;
    const walkRoot = (root: Element | ShadowRoot, depth: number) => {
      if (depth > 8 || scanned >= 3000) return;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node: Node | null =
        root.nodeType === 1 ? walker.currentNode : walker.nextNode();
      for (; node && scanned < 3000; node = walker.nextNode()) {
        scanned++;
        if (selected.images && node instanceof HTMLImageElement) addImage(node);
        if (selected.images && node instanceof HTMLVideoElement)
          add(node.poster);
        if (
          node instanceof HTMLVideoElement ||
          (node instanceof Element && node.localName === "audio")
        ) {
          addMedia(node as HTMLMediaElement);
        }
        if (node instanceof Element && node.shadowRoot) {
          walkRoot(node.shadowRoot, depth + 1);
        }
      }
    };
    walkRoot(document.documentElement, 0);
  }

  function schedule() {
    if (!stopped && timer === undefined) {
      timer = setTimeout(scan, 1000);
    }
  }

  function loaded(event: Event) {
    if (event.target instanceof HTMLImageElement) {
      if (selected.images) addImage(event.target);
    } else if (
      selected.media &&
      (event.target instanceof HTMLVideoElement ||
        (event.target instanceof Element && event.target.localName === "audio"))
    ) {
      const node = event.target as HTMLMediaElement;
      addMedia(node);
      if (event.type === "encrypted") {
        markProtectedManifests();
        const key = node.srcObject
          ? `element:${elementIdentity(node)}`
          : (http(node.currentSrc || node.src) ??
            blob(node.currentSrc || node.src));
        const item = key !== undefined ? media.get(key) : undefined;
        if (item) item.status = "protected";
      }
    }
  }

  function observeEntries(entries: PerformanceEntry[]) {
    for (const entry of entries.slice(-1000)) {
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
      let item = href ? media.get(href) : undefined;
      const type =
        selected.media && href
          ? manifestType(
              href,
              (resource as PerformanceResourceTiming & { contentType?: string })
                .contentType,
            )
          : undefined;
      // MIME and URL are advisory evidence, not validated bodies or permission.
      // Never collect opaque fetch URLs or individual segment payloads.
      if (
        href &&
        type &&
        ["fetch", "xmlhttprequest", "video", "audio", "other"].includes(
          resource.initiatorType,
        ) &&
        (!resource.responseStatus ||
          resource.responseStatus === 200 ||
          resource.responseStatus === 304) &&
        (item || (media.size < 50 && mediaRetained + href.length <= 131072))
      ) {
        if (!item) mediaRetained += href.length;
        manifestUrls.add(href);
        item = {
          ...item,
          url: href,
          category: "video",
          type,
          ...(protectedMediaSeen ? { status: "protected" as const } : {}),
        };
        media.set(href, item);
      }
      // Propagate advisory media MIME to already-observed DOM media elements
      // without admitting arbitrary fetch/XHR media or segment requests.
      if (item && href && !manifestUrls.has(href) && !item.type) {
        const mediaMime = progressiveMediaMime(
          (resource as PerformanceResourceTiming & { contentType?: string })
            .contentType,
        );
        if (mediaMime) item.type = mediaMime;
      }
      // Record HTTP error statuses (4xx/5xx) on already-observed DOM media
      // items so 401/403/410 failures are surfaced honestly without treating
      // status 0 (TAO withheld) as an error.
      if (
        item &&
        href &&
        typeof resource.responseStatus === "number" &&
        resource.responseStatus >= 400
      ) {
        item.httpStatus = resource.responseStatus;
      }
      // Only a complete 200/304 response can give an advisory total. Partial
      // 206 transfers and TAO-withheld sizes (0) are not full file sizes.
      // Manifest byte length is not the eventual media output size.
      if (
        item &&
        href &&
        !manifestUrls.has(href) &&
        (resource.responseStatus === 200 || resource.responseStatus === 304) &&
        Number.isSafeInteger(resource.decodedBodySize) &&
        resource.decodedBodySize > 0
      ) {
        item.observedSize = resource.decodedBodySize;
      }
      const observedFont =
        selected.fonts &&
        href !== undefined &&
        /\.(ttf|otf|woff2?)$/i.test(new URL(href).pathname) &&
        ["css", "link", "font"].includes(resource.initiatorType) &&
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
      if (isAdvanced) {
        if (advanced.size >= 30 && !advanced.has(href)) continue;
        advanced.add(href);
      } else if (
        (!selected.images || resource.initiatorType !== "img") &&
        (!href || !urls.has(href))
      )
        continue;
      add(resource.name);
      if (
        resource.responseStatus &&
        resource.responseStatus !== 200 &&
        resource.responseStatus !== 304
      )
        continue;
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
    document.removeEventListener("loadedmetadata", loaded, true);
    document.removeEventListener("loadstart", loaded, true);
    document.removeEventListener("encrypted", loaded, true);
    window.removeEventListener("pagehide", stop);
    urls.clear();
    sizes.clear();
    textureCandidates.clear();
    pixelUrls.clear();
    imageDimensions.clear();
    advanced.clear();
    media.clear();
    manifestUrls.clear();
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
    sizes,
    textureCandidates,
    pixelUrls,
    imageDimensions,
    media,
    elementIds,
    stop,
  };
  scope.__frillensQuickObservationV1 = observation;
  try {
    // Observe current and subsequent image URL metadata only.
    scan();
    if (selected.images || selected.media)
      document.addEventListener("load", loaded, true);
    if (selected.media) {
      document.addEventListener("loadedmetadata", loaded, true);
      document.addEventListener("loadstart", loaded, true);
      document.addEventListener("encrypted", loaded, true);
    }
    window.addEventListener("pagehide", stop, { once: true });
    if (selected.images || selected.media) {
      mutationObserver = new MutationObserver(schedule);
      mutationObserver.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["src", "srcset", "poster"],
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
      sizes?: Map<string, number>;
      textureCandidates?: Map<string, number | undefined>;
      pixelUrls?: Set<string>;
      imageDimensions?: Map<string, { width: number; height: number }>;
      media?: Map<string, unknown>;
    };
  };
  const observation = scope.__frillensQuickObservationV1;
  if (!observation || !(observation.urls instanceof Set)) return null;
  const known = new Set(knownUrls.slice(0, 200));
  const sizeUpdates = new Map<string, number>();
  for (const entry of performance.getEntriesByType("resource").slice(-1000)) {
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
  return {
    origin: location.origin,
    href: location.href,
    generation: observation.generation,
    textureCandidates: [...(observation.textureCandidates ?? [])].map(
      ([url, observedSize]) => ({ url, source: "dom", observedSize }),
    ),
    sizeUpdates: [...sizeUpdates].map(([url, observedSize]) => ({
      url,
      observedSize,
    })),
    urls: [...observation.urls].slice(0, 200).map((url) => ({
      url,
      source: "dom",
      observedSize: observation.sizes?.get(url),
      ...(observation.imageDimensions?.has(url)
        ? { dimensions: observation.imageDimensions.get(url) }
        : {}),
    })),
    ...(observation.pixelUrls?.size
      ? { suppressedImageUrls: [...observation.pixelUrls].slice(0, 200) }
      : {}),
    media: [...(observation.media?.values() ?? [])].slice(0, 50),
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
