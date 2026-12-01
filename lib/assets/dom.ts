import type { AssetClassification } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import { isLocalBlobUrl, MAX_DATA_URL, MAX_LOCAL_TOTAL } from "./local";
import { assetFilename } from "./resource";
import { parseSvgHint, type SvgHint } from "./svg-resolver";
import { SVG_VISUAL_PROPERTIES } from "./svg-style";

export const MAX_INLINE_BYTES = 64 * 1024;
export const MAX_INLINE_TOTAL = 1024 * 1024;

// Fixed, bundled expression, not code received from the inspected page.
// Read only the top document. Treat its return value as untrusted.
export const DOM_SCAN = String.raw`(() => {
  const urls = [];
  const svgs = [];
  const svgHints = [];
  const svgProperties = ${JSON.stringify(SVG_VISUAL_PROPERTIES)};
  let svgNodeBudget = 512;
  const seen = new Set();
  const urlIndex = new Map();
  let bytes = 0;
  let localBytes = 0;
  const add = (value, source, width, height) => {
    if (!value || value.length > 131072) return;
    const dims =
      typeof width === "number" && typeof height === "number" && width > 0 && height > 0
        ? { width: Math.round(width), height: Math.round(height) }
        : undefined;
    if (value.startsWith("data:") || value.startsWith("blob:")) {
      const key = source + ":" + value;
      if (seen.has(key)) {
        const idx = urlIndex.get(key);
        if (idx !== undefined && dims && !urls[idx].dimensions) urls[idx].dimensions = dims;
        return;
      }
      if (urls.length >= 200 || localBytes + value.length > 1048576) return;
      seen.add(key);
      localBytes += value.length;
      urlIndex.set(key, urls.length);
      urls.push(dims ? { url: value, source, dimensions: dims } : { url: value, source });
      return;
    }
    if (value.length > 8192) return;
    try {
      const url = new URL(value, document.baseURI);
      if (!["http:", "https:"].includes(url.protocol) ||
          url.username || url.password) return;
      url.hash = "";
      const key = source + ":" + url.href;
      if (seen.has(key)) {
        const idx = urlIndex.get(key);
        if (idx !== undefined && dims && !urls[idx].dimensions) urls[idx].dimensions = dims;
        return;
      }
      if (urls.length >= 200) return;
      seen.add(key);
      urlIndex.set(key, urls.length);
      urls.push(dims ? { url: url.href, source, dimensions: dims } : { url: url.href, source });
    } catch {}
  };
  const extractCssUrls = (value) => {
    if (!value || value === "none" || value.length > 131072) return;
    const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi;
    for (const match of value.matchAll(pattern)) {
      const url = match[1] ?? match[2] ?? match[3];
      if (url && !url.includes("\\")) add(url, "background");
    }
  };
  const backgrounds = (element, pseudo) => {
    const style = getComputedStyle(element, pseudo);
    extractCssUrls(style.backgroundImage);
    extractCssUrls(style.maskImage);
    extractCssUrls(style.listStyleImage);
  };
  const root = document.documentElement;
  if (!root) return { urls, svgs };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let element = walker.currentNode;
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
    if (element instanceof SVGSVGElement && !element.ownerSVGElement &&
        svgs.length < 60 && bytes < 1048576) {
      const code = new XMLSerializer().serializeToString(element);
      if (code.length <= 65536) {
        const size = new TextEncoder().encode(code).length;
        if (size <= 65536 && bytes + size <= 1048576) {
          svgs.push(code);
          const style = getComputedStyle(element);
          let bounds;
          try {
            const box = element.getBBox();
            bounds = [box.x, box.y, box.width, box.height];
          } catch {}
          const nodes = [];
          const elements = svgNodeBudget > 0 ? [element, ...Array.from(element.querySelectorAll("*")).slice(0, Math.min(127, svgNodeBudget - 1))] : [];
          svgNodeBudget -= elements.length;
          const index = new Map(elements.map((node, i) => [node, i]));
          for (const [i, node] of elements.entries()) {
            if (node.localName === "animate") continue;
            if (node.closest("defs, symbol") && node.localName !== "stop") continue;
            const values = {};
            const computed = getComputedStyle(node);
            for (const key of svgProperties) {
              let value = computed.getPropertyValue(key).trim();
              const match = /^url\(["']?([^"')]+)["']?\)$/.exec(value);
              if (match) {
                try {
                  const url = new URL(match[1], document.baseURI);
                  const here = new URL(location.href);
                  here.hash = "";
                  const hash = url.hash;
                  url.hash = "";
                  if (url.href === here.href && /^#[\w.-]+$/.test(hash)) value = "url(" + hash + ")";
                } catch {}
              }
              if (value && value.length <= 160) values[key] = value;
            }
            nodes.push({ index: i, tag: node.localName, values, motion: [] });
          }
          if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
            let count = 0;
            for (const animation of element.getAnimations({ subtree: true }).slice(0, 24)) {
              if (count >= 12 || animation.playState !== "running") continue;
              const effect = animation.effect;
              if (!(effect instanceof KeyframeEffect) || !effect.target || effect.pseudoElement) continue;
              const targetIndex = index.get(effect.target);
              const target = nodes.find((node) => node.index === targetIndex);
              if (!target || target.motion.length >= 3) continue;
              const timing = effect.getTiming();
              if (timing.direction !== "normal" || timing.easing !== "linear" || timing.delay !== 0 || timing.iterationStart !== 0 || animation.playbackRate !== 1 ||
                  typeof timing.duration !== "number" || timing.duration < 500 || timing.duration > 60000) continue;
              const frames = effect.getKeyframes();
              if (frames.length < 2 || frames.length > 12 || frames.some((frame) => frame.easing !== "linear" || frame.composite !== "auto" && frame.composite !== "replace")) continue;
              for (const [property, key] of [["opacity","opacity"],["stroke-opacity","strokeOpacity"],["fill-opacity","fillOpacity"],["stroke-width","strokeWidth"],["stroke-dashoffset","strokeDashoffset"]]) {
                if (count >= 12 || target.motion.length >= 3) break;
                if (target.motion.some((m) => m.property === property)) continue;
                const values = frames.map((frame) => frame[key]);
                if (!values.every((v) => typeof v === "string" && v.length <= 24)) continue;
                target.motion.push({
                  property, values, times: frames.map((frame) => frame.computedOffset),
                  duration: timing.duration,
                  repeat: Math.min(20, Math.max(1, Math.floor(timing.iterations ?? 1))),
                });
                count++;
              }
            }
          }
          svgHints.push({ color: style.color, fill: style.fill, stroke: style.stroke, bounds, nodes });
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
  return { urls, svgs, svgHints };
})()`;

export interface DomImage {
  url: string;
  source: "dom" | "background";
  classification: AssetClassification | null;
  name: string;
  dimensions?: { width: number; height: number };
}

const extensions: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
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
  const classification = classifyAssetMimeType(
    Object.hasOwn(extensions, extension) ? (extensions[extension] ?? "") : "",
  );
  const dimensions = parseDimensions(item.dimensions);
  return {
    url: url.href,
    source: item.source,
    classification,
    name: classification ? assetFilename(url, classification.format) : "",
    ...(dimensions ? { dimensions } : {}),
  };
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
    dimensions?: { width: number; height: number };
  }[] = [];
  let localBytes = 0;
  if (Array.isArray(item.urls)) {
    for (const raw of item.urls.slice(0, 200)) {
      if (typeof raw === "object" && raw !== null) {
        const { url, source, dimensions } = raw as Record<string, unknown>;
        if (
          typeof url === "string" &&
          (source === "dom" || source === "background") &&
          ((url.startsWith("data:") && url.length <= MAX_DATA_URL) ||
            isLocalBlobUrl(url)) &&
          localBytes + url.length <= MAX_LOCAL_TOTAL
        ) {
          const parsedDims = parseDimensions(dimensions);
          locals.push({
            url,
            source,
            ...(parsedDims ? { dimensions: parsedDims } : {}),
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
  let remainingNodes = 512;
  if (Array.isArray(item.svgs)) {
    for (const [index, raw] of item.svgs.slice(0, 60).entries()) {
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
  return {
    urls,
    svgs,
    locals,
    ...(Array.isArray(item.svgHints) ? { svgHints } : {}),
  };
}
