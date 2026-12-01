import type { AssetClassification } from "../../types/asset";
import { classifyAssetMimeType } from "./classify";
import { isLocalBlobUrl, MAX_DATA_URL, MAX_LOCAL_TOTAL } from "./local";
import { assetFilename } from "./resource";

export const MAX_INLINE_BYTES = 64 * 1024;
export const MAX_INLINE_TOTAL = 1024 * 1024;

// Fixed, bundled expression, not code received from the inspected page.
// Read only the top document. Treat its return value as untrusted.
export const DOM_SCAN = String.raw`(() => {
  const urls = [];
  const svgs = [];
  const seen = new Set();
  let bytes = 0;
  let localBytes = 0;
  const add = (value, source) => {
    if (!value || urls.length >= 200 || value.length > 131072) return;
    if (value.startsWith("data:") || value.startsWith("blob:")) {
      if (localBytes + value.length > 1048576) return;
      const key = source + ":" + value;
      if (seen.has(key)) return;
      seen.add(key);
      localBytes += value.length;
      urls.push({ url: value, source });
      return;
    }
    if (value.length > 8192) return;
    try {
      const url = new URL(value, document.baseURI);
      if (!["http:", "https:"].includes(url.protocol) ||
          url.username || url.password) return;
      url.hash = "";
      const key = source + ":" + url.href;
      if (seen.has(key)) return;
      seen.add(key);
      urls.push({ url: url.href, source });
    } catch {}
  };
  const backgrounds = (element, pseudo) => {
    const value = getComputedStyle(element, pseudo).backgroundImage;
    if (!value || value.length > 131072) return;
    const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi;
    for (const match of value.matchAll(pattern)) {
      const url = match[1] ?? match[2] ?? match[3];
      if (url && !url.includes("\\")) add(url, "background");
    }
  };
  const root = document.documentElement;
  if (!root) return { urls, svgs };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let element = walker.currentNode;
  for (let i = 0; element && i < 3000; i++, element = walker.nextNode()) {
    if (element instanceof HTMLImageElement) {
      add(element.currentSrc || element.src, "dom");
    }
    if (element instanceof HTMLVideoElement) add(element.poster, "dom");
    if (element instanceof SVGSVGElement && !element.ownerSVGElement &&
        svgs.length < 60 && bytes < 1048576) {
      const code = new XMLSerializer().serializeToString(element);
      if (code.length <= 65536) {
        const size = new TextEncoder().encode(code).length;
        if (size <= 65536 && bytes + size <= 1048576) {
          svgs.push(code);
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
  return { urls, svgs, locals };
})()`;

export interface DomImage {
  url: string;
  source: "dom" | "background";
  classification: AssetClassification | null;
  name: string;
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
  return {
    url: url.href,
    source: item.source,
    classification,
    name: classification ? assetFilename(url, classification.format) : "",
  };
}

export function parseDomSnapshot(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return { urls: [], svgs: [], locals: [] };
  }
  const item = value as Record<string, unknown>;
  const urls: DomImage[] = [];
  const svgs: string[] = [];
  const locals: { url: string; source: "dom" | "background" }[] = [];
  let localBytes = 0;
  if (Array.isArray(item.urls)) {
    for (const raw of item.urls.slice(0, 200)) {
      if (typeof raw === "object" && raw !== null) {
        const { url, source } = raw as Record<string, unknown>;
        if (
          typeof url === "string" &&
          (source === "dom" || source === "background") &&
          ((url.startsWith("data:") && url.length <= MAX_DATA_URL) ||
            isLocalBlobUrl(url)) &&
          localBytes + url.length <= MAX_LOCAL_TOTAL
        ) {
          locals.push({ url, source });
          localBytes += url.length;
          continue;
        }
      }
      const parsed = parseDomImage(raw);
      if (parsed) urls.push(parsed);
    }
  }
  let total = 0;
  if (Array.isArray(item.svgs)) {
    for (const raw of item.svgs.slice(0, 60)) {
      if (typeof raw !== "string" || raw.length > MAX_INLINE_BYTES) continue;
      const size = new TextEncoder().encode(raw).length;
      if (size > MAX_INLINE_BYTES || total + size > MAX_INLINE_TOTAL) continue;
      svgs.push(raw);
      total += size;
    }
  }
  return { urls, svgs };
}
