import type { Asset, AssetSource } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import {
  createAssetBlob,
  decodeAssetBytes,
  validatedImageBlob,
} from "./content";
import { MAX_INLINE_TOTAL, parseDomSnapshot } from "./dom";
import { exportName } from "./export";
import {
  dataImage,
  imageFormat,
  isLocalBlobUrl,
  MAX_LOCAL_TOTAL,
} from "./local";
import { assetFilename, MAX_ASSET_BYTES, MAX_ASSETS } from "./resource";
import { resolveInlineSvgs } from "./svg-resolver";
import { SVG_VISUAL_PROPERTIES } from "./svg-style";

export interface PopupInspectionState {
  assets: Asset[];
  host: string;
  supported: boolean;
  scanned: boolean;
  error: string | null;
}

export interface PopupSession {
  inspect: (external?: boolean) => Promise<void>;
  clear: () => void;
  dispose: () => void;
  read: (asset: Asset) => Promise<Blob>;
  getTabHost: () => Promise<{ host: string; supported: boolean }>;
}

// Executed inside the active tab via chrome.scripting.executeScript (explicit user action).
function scanActiveDocument(svgProperties: readonly string[]) {
  const urls: {
    url: string;
    source: "dom" | "background";
    dimensions?: { width: number; height: number };
  }[] = [];
  const svgs: string[] = [];
  const svgHints: {
    color: string;
    fill: string;
    stroke: string;
    bounds?: number[];
    nodes?: unknown[];
  }[] = [];
  const seen = new Set<string>();
  const urlIndex = new Map<string, number>();
  let bytes = 0;
  let localBytes = 0;
  let svgNodeBudget = 512;

  const add = (
    value: string,
    source: "dom" | "background",
    width?: number,
    height?: number,
  ) => {
    if (!value || value.length > 131072) return;
    const dims =
      typeof width === "number" &&
      typeof height === "number" &&
      width > 0 &&
      height > 0
        ? { width: Math.round(width), height: Math.round(height) }
        : undefined;
    if (value.startsWith("data:") || value.startsWith("blob:")) {
      const key = `${source}:${value}`;
      if (seen.has(key)) {
        const idx = urlIndex.get(key);
        const existing = idx !== undefined ? urls[idx] : undefined;
        if (existing && dims && !existing.dimensions) {
          existing.dimensions = dims;
        }
        return;
      }
      if (urls.length >= 200 || localBytes + value.length > 1048576) return;
      seen.add(key);
      localBytes += value.length;
      urlIndex.set(key, urls.length);
      urls.push(
        dims
          ? { url: value, source, dimensions: dims }
          : { url: value, source },
      );
      return;
    }
    if (value.length > 8192) return;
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
      const key = `${source}:${url.href}`;
      if (seen.has(key)) {
        const idx = urlIndex.get(key);
        const existing = idx !== undefined ? urls[idx] : undefined;
        if (existing && dims && !existing.dimensions) {
          existing.dimensions = dims;
        }
        return;
      }
      if (urls.length >= 200) return;
      seen.add(key);
      urlIndex.set(key, urls.length);
      urls.push(
        dims
          ? { url: url.href, source, dimensions: dims }
          : { url: url.href, source },
      );
    } catch {}
  };

  const extractCssUrls = (value: string) => {
    if (!value || value === "none" || value.length > 131072) return;
    const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi;
    for (const match of value.matchAll(pattern)) {
      const url = match[1] ?? match[2] ?? match[3];
      if (url && !url.includes("\\")) add(url, "background");
    }
  };

  const backgrounds = (element: Element, pseudo: string | null) => {
    const style = getComputedStyle(element, pseudo);
    extractCssUrls(style.backgroundImage);
    extractCssUrls(style.maskImage);
    extractCssUrls(style.listStyleImage);
  };

  const root = document.documentElement;
  if (!root) return { urls, svgs, svgHints, origin: location.origin };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let element: Node | null = walker.currentNode;
  for (let i = 0; element && i < 3000; i++, element = walker.nextNode()) {
    if (element instanceof HTMLImageElement) {
      add(
        element.currentSrc || element.src,
        "dom",
        element.complete ? element.naturalWidth : 0,
        element.complete ? element.naturalHeight : 0,
      );
    }
    if (element instanceof HTMLVideoElement) add(element.poster, "dom");
    if (
      element instanceof SVGSVGElement &&
      !element.ownerSVGElement &&
      svgs.length < 60 &&
      bytes < 1048576
    ) {
      const code = new XMLSerializer().serializeToString(element);
      if (code.length <= 65536) {
        const size = new TextEncoder().encode(code).length;
        if (size <= 65536 && bytes + size <= 1048576) {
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
                    Math.min(127, svgNodeBudget - 1),
                  ),
                ]
              : [];
          svgNodeBudget -= elements.length;
          const index = new Map(elements.map((node, i) => [node, i]));
          for (const [i, node] of elements.entries()) {
            if (node.closest("defs, symbol") && node.localName !== "stop")
              continue;
            const values: Record<string, string> = {};
            const computed = getComputedStyle(node);
            for (const key of svgProperties) {
              let value = computed.getPropertyValue(key).trim();
              const match = /^url\(["']?([^"')]+)["']?\)$/.exec(value);
              if (match) {
                try {
                  const url = new URL(match[1] ?? "", document.baseURI);
                  const here = new URL(location.href);
                  here.hash = "";
                  const hash = url.hash;
                  url.hash = "";
                  if (url.href === here.href && /^#[\w.-]+$/.test(hash))
                    value = `url(${hash})`;
                } catch {}
              }
              if (value && value.length <= 160) values[key] = value;
            }
            nodes.push({ index: i, tag: node.localName, values, motion: [] });
          }
          if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
            let count = 0;
            for (const animation of element
              .getAnimations({ subtree: true })
              .slice(0, 24)) {
              if (count >= 12 || animation.playState !== "running") continue;
              const effect = animation.effect;
              if (
                !(effect instanceof KeyframeEffect) ||
                !effect.target ||
                effect.pseudoElement
              )
                continue;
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
              )
                continue;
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
              )
                continue;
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
                  (frame) => (frame as unknown as Record<string, unknown>)[key],
                );
                if (
                  !values.every((v) => typeof v === "string" && v.length <= 24)
                )
                  continue;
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
            ...(bounds ? { bounds } : {}),
            nodes,
          });
          bytes += size;
        }
      }
    }
    if (element instanceof Element) {
      backgrounds(element, null);
      backgrounds(element, "::before");
      backgrounds(element, "::after");
    }
  }
  return { urls, svgs, svgHints, origin: location.origin };
}

// Executed inside the scanned document for user-initiated previews or export.
// Explicit ON enables ordinary CORS reads of observed HTTP image URLs.
async function readObservedResource(
  targetUrl: string,
  maxBytes: number,
  expectedOrigin: string,
  external: boolean,
) {
  try {
    const parsed = new URL(targetUrl);
    const isBlob = parsed.protocol === "blob:";
    if (location.origin !== expectedOrigin) return { failed: true };
    const allowedOrigin = isBlob
      ? parsed.origin === location.origin
      : ["http:", "https:"].includes(parsed.protocol) &&
        !parsed.username &&
        !parsed.password &&
        (parsed.origin === location.origin || external);
    if (!allowedOrigin) return { failed: true };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(targetUrl, {
        credentials: "omit",
        mode: "cors",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: isBlob ? "default" : "force-cache",
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return { failed: true };
      const mime = response.headers.get("content-type") || "";
      if (!/^image\/(png|jpeg|webp|avif|gif|svg\+xml)(?:;|$)/i.test(mime)) {
        return { failed: true, reason: "mime" };
      }
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > maxBytes) return { failed: true, reason: "oversize" };
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      let binary = "";
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += 8192) {
          binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
        }
      }
      return { mime, body: btoa(binary) };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { failed: true };
  }
}

export function isInspectableTabUrl(rawUrl: string | undefined): {
  supported: boolean;
  host: string;
  origin: string | null;
} {
  if (!rawUrl) return { supported: false, host: "", origin: null };
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol)) {
      return { supported: false, host: url.protocol, origin: null };
    }
    return { supported: true, host: url.host, origin: url.origin };
  } catch {
    return { supported: false, host: "", origin: null };
  }
}

export function createPopupSession(
  onChange: (state: PopupInspectionState) => void,
): PopupSession {
  let generation = 0;
  let activeTabId: number | null = null;
  let activeOrigin: string | null = null;
  let nextId = 0;
  const assets = new Map<number, Asset>();
  const readers = new Map<number, () => Promise<Blob>>();
  let state: PopupInspectionState = {
    assets: [],
    host: "",
    supported: true,
    scanned: false,
    error: null,
  };

  function emit(next: Partial<PopupInspectionState>) {
    state = { ...state, ...next };
    onChange(state);
  }

  function clear() {
    generation += 1;
    assets.clear();
    readers.clear();
    emit({ assets: [], scanned: false, error: null });
  }

  function onTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) {
    if (
      tabId === activeTabId &&
      (changeInfo.url || changeInfo.status === "loading")
    ) {
      clear();
    }
  }

  function onTabRemoved(tabId: number) {
    if (tabId === activeTabId) {
      activeTabId = null;
      activeOrigin = null;
      clear();
    }
  }

  chrome.tabs.onUpdated.addListener(onTabUpdated);
  chrome.tabs.onRemoved.addListener(onTabRemoved);

  async function getTabHost() {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const check = isInspectableTabUrl(tab?.url);
    activeTabId = tab?.id ?? null;
    activeOrigin = check.origin;
    emit({ host: check.host, supported: check.supported });
    return { host: check.host, supported: check.supported };
  }

  async function inspect(external = false) {
    clear();
    const revision = generation;
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (revision !== generation) return;
    const tabId = tab?.id;
    const check = isInspectableTabUrl(tab?.url);
    activeTabId = tabId ?? null;
    activeOrigin = check.origin;
    if (tabId === undefined || !check.supported || !check.origin) {
      emit({
        assets: [],
        host: check.host,
        supported: false,
        scanned: true,
        error: null,
      });
      return;
    }

    const origin = check.origin;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: scanActiveDocument,
        args: [[...SVG_VISUAL_PROPERTIES]],
      });
      if (revision !== generation) return;
      const rawResult = results[0]?.result as
        | Record<string, unknown>
        | undefined;
      if (rawResult?.origin && rawResult.origin !== check.origin) {
        throw new Error("unavailable");
      }
      const documentId = results[0]?.documentId;
      const target = documentId
        ? { tabId, documentIds: [documentId] }
        : { tabId };
      const snapshot = parseDomSnapshot(rawResult);
      const urls = new Map<string, number>();
      let inlineBytes = 0;
      let localBytes = 0;

      const mergeSources = (asset: Asset, sources: AssetSource[]) => [
        ...new Set([...asset.sources, ...sources]),
      ];

      for (const item of snapshot.urls) {
        const existingId = urls.get(item.url);
        const existing =
          existingId === undefined ? undefined : assets.get(existingId);
        if (existing) {
          assets.set(existing.id, {
            ...existing,
            ...(item.dimensions && !existing.dimensions
              ? { dimensions: item.dimensions }
              : {}),
            sources: mergeSources(existing, [item.source]),
          });
          continue;
        }
        if (assets.size >= MAX_ASSETS) continue;
        let sameOrigin = false;
        try {
          sameOrigin = new URL(item.url).origin === check.origin;
        } catch {
          sameOrigin = false;
        }
        const id = ++nextId;
        const asset: Asset = {
          ...(item.classification ?? { format: "unknown", category: "image" }),
          id,
          name: item.name || assetFilename(new URL(item.url), "unknown"),
          ...(item.classification
            ? { formatConfidence: "inferred" as const }
            : {}),
          size: null,
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
          readable: sameOrigin || external,
          sources: [item.source],
        };
        urls.set(item.url, id);
        assets.set(id, asset);
        if (sameOrigin || external) {
          const targetTabId = tabId;
          const targetUrl = item.url;
          readers.set(id, async () => {
            if (generation !== revision || activeTabId !== targetTabId) {
              throw new Error("unavailable");
            }
            const res = await chrome.scripting.executeScript({
              target,
              func: readObservedResource,
              args: [targetUrl, MAX_ASSET_BYTES, origin, external],
            });
            if (generation !== revision) throw new Error("unavailable");
            const data = res[0]?.result as
              | { mime?: unknown; body?: unknown; reason?: unknown }
              | undefined;
            const fmt =
              typeof data?.mime === "string" ? imageFormat(data.mime) : null;
            if (!fmt || typeof data?.body !== "string") {
              throw new Error(
                data?.reason === "oversize"
                  ? "oversize"
                  : data?.reason === "mime"
                    ? "unsupported"
                    : "unavailable",
              );
            }
            return validatedImageBlob(
              decodeAssetBytes(data.body, "base64", fmt),
              fmt,
            );
          });
        }
      }

      for (const item of snapshot.locals) {
        const existingId = urls.get(item.url);
        const existing =
          existingId === undefined ? undefined : assets.get(existingId);
        if (existing) {
          assets.set(existing.id, {
            ...existing,
            ...(item.dimensions && !existing.dimensions
              ? { dimensions: item.dimensions }
              : {}),
            sources: mergeSources(existing, [item.source]),
          });
          continue;
        }
        if (
          assets.size >= MAX_ASSETS ||
          localBytes + item.url.length > MAX_LOCAL_TOTAL
        ) {
          continue;
        }
        const id = ++nextId;
        if (item.url.startsWith("data:")) {
          try {
            const blob = dataImage(item.url);
            const classification = classifyAssetMimeType(blob.type);
            if (!classification) continue;
            assets.set(id, {
              ...classification,
              id,
              name: `data-${id}.${classification.format}`,
              size: blob.size,
              ...(item.dimensions ? { dimensions: item.dimensions } : {}),
              readable: true,
              sources: ["data", item.source],
            });
            readers.set(id, () => Promise.resolve(blob));
          } catch {
            continue;
          }
        } else if (isLocalBlobUrl(item.url)) {
          let sameOrigin = false;
          try {
            sameOrigin = new URL(item.url).origin === check.origin;
          } catch {
            sameOrigin = false;
          }
          assets.set(id, {
            id,
            name: `blob-${id}`,
            format: "unknown",
            category: "image",
            size: null,
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            readable: sameOrigin,
            sources: ["blob", item.source],
          });
          if (sameOrigin) {
            const targetTabId = tabId;
            const targetUrl = item.url;
            readers.set(id, async () => {
              if (generation !== revision || activeTabId !== targetTabId) {
                throw new Error("unavailable");
              }
              const res = await chrome.scripting.executeScript({
                target,
                func: readObservedResource,
                args: [targetUrl, MAX_ASSET_BYTES, origin, false],
              });
              if (generation !== revision) throw new Error("unavailable");
              const data = res[0]?.result as
                | { mime?: unknown; body?: unknown; reason?: unknown }
                | undefined;
              const fmt =
                typeof data?.mime === "string" ? imageFormat(data.mime) : null;
              if (!fmt || typeof data?.body !== "string") {
                throw new Error(
                  data?.reason === "oversize"
                    ? "oversize"
                    : data?.reason === "mime"
                      ? "unsupported"
                      : "unavailable",
                );
              }
              return validatedImageBlob(
                decodeAssetBytes(data.body, "base64", fmt),
                fmt,
              );
            });
          }
        }
        urls.set(item.url, id);
        localBytes += item.url.length;
      }

      const inlineSeen = new Set<string>();
      for (const resolved of resolveInlineSvgs(
        snapshot.svgs,
        snapshot.svgHints,
      )) {
        const { code, original, name } = resolved;
        if (assets.size >= MAX_ASSETS || inlineSeen.has(code)) continue;
        const size = new TextEncoder().encode(code).length;
        const retained =
          size + (original ? new TextEncoder().encode(original).length : 0);
        if (inlineBytes + retained > MAX_INLINE_TOTAL) break;
        let blob: Blob;
        try {
          blob = createAssetBlob(code, "", "svg");
        } catch {
          continue;
        }
        inlineSeen.add(code);
        inlineBytes += retained;
        const id = ++nextId;
        assets.set(id, {
          id,
          format: "svg",
          category: "vector",
          name: name ?? `inline-${id}.svg`,
          ...(original ? { svgOriginal: original } : {}),
          size,
          readable: true,
          sources: ["inline"],
        });
        readers.set(id, () => Promise.resolve(blob));
      }

      emit({
        assets: [...assets.values()],
        host: check.host,
        supported: true,
        scanned: true,
        error: null,
      });
    } catch {
      if (revision === generation) {
        emit({
          assets: [],
          host: check.host,
          supported: true,
          scanned: true,
          error: "popupScanFailed",
        });
      }
    }
  }

  async function read(asset: Asset): Promise<Blob> {
    const reader = readers.get(asset.id);
    if (!reader || !activeOrigin) throw new Error("unavailable");
    const revision = generation;
    const blob = await reader();
    if (revision !== generation) throw new Error("unavailable");
    const current = assets.get(asset.id);
    const classification = classifyAssetMimeType(blob.type);
    if (current && classification) {
      const updated: Asset = {
        ...current,
        ...classification,
        formatConfidence: "confirmed",
        name: exportName(current, blob),
        size: blob.size,
      };
      if (
        current.formatConfidence !== "confirmed" ||
        current.format !== updated.format ||
        current.size !== updated.size
      ) {
        assets.set(asset.id, updated);
        emit({ assets: [...assets.values()] });
      }
    }
    return blob;
  }

  function dispose() {
    clear();
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
    chrome.tabs.onRemoved.removeListener(onTabRemoved);
  }

  return { inspect, clear, dispose, read, getTabHost };
}
