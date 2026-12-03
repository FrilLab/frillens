// This function is serialized by chrome.scripting.executeScript. Keep it
// self-contained, in the isolated world, and never read response bodies here.
export function quickObserver(
  action: "start" | "stop",
  expectedOrigin: string,
): boolean {
  if (location.origin !== expectedOrigin) return false;
  type Observation = {
    urls: Set<string>;
    sizes: Map<string, number>;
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
  if (existing) return true;

  const urls = new Set<string>();
  const sizes = new Map<string, number>();
  let retained = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let performanceObserver: PerformanceObserver | undefined;
  let mutationObserver: MutationObserver | undefined;

  function add(value: string) {
    if (stopped || urls.size >= 200 || !value || value.length > 8192) return;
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
      if (urls.has(url.href) || retained + url.href.length > 524288) return;
      urls.add(url.href);
      retained += url.href.length;
    } catch {}
  }

  function scan() {
    timer = undefined;
    if (stopped || urls.size >= 200 || !document.documentElement) return;
    const walker = document.createTreeWalker(
      document.documentElement,
      NodeFilter.SHOW_ELEMENT,
    );
    let node: Node | null = walker.currentNode;
    for (let i = 0; node && i < 3000; i++, node = walker.nextNode()) {
      if (node instanceof HTMLImageElement) add(node.currentSrc || node.src);
      if (node instanceof HTMLVideoElement) add(node.poster);
      if (urls.size >= 200) break;
    }
  }

  function schedule() {
    if (!stopped && timer === undefined && urls.size < 200) {
      timer = setTimeout(scan, 1000);
    }
  }

  function loaded(event: Event) {
    if (event.target instanceof HTMLImageElement) {
      add(event.target.currentSrc || event.target.src);
    }
  }

  function observeEntries(entries: PerformanceEntry[]) {
    for (const entry of entries.slice(-1000)) {
      if (entry.entryType !== "resource") continue;
      const resource = entry as PerformanceResourceTiming;
      if (resource.initiatorType !== "img") continue;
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
    sizes.clear();
    if (scope.__frillensQuickObservationV1 === observation) {
      delete scope.__frillensQuickObservationV1;
    }
  }

  const observation = { urls, sizes, stop };
  scope.__frillensQuickObservationV1 = observation;
  try {
    // Observe current and subsequent image URL metadata only.
    scan();
    document.addEventListener("load", loaded, true);
    window.addEventListener("pagehide", stop, { once: true });
    mutationObserver = new MutationObserver(schedule);
    mutationObserver.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "poster"],
    });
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
