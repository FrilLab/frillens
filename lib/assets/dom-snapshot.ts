import type {
  AssetClassification,
  AssetFormat,
  DeclaredImageCandidate,
} from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import { classifyAssetMimeType } from "./classify";
import {
  discoveryMetadataFits,
  MAX_DISCOVERY_ASSETS,
} from "./discovery-budget";
import { classifyExtendedExtension } from "./extended-formats";
import { isLocalBlobUrl, MAX_DATA_URL, MAX_LOCAL_TOTAL } from "./local";
import { type DomMedia, parseDomMediaList } from "./media-discovery";
import { assetFilename } from "./resource";
import { parseSvgHint } from "./svg/resolver";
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
    scannedElements: Math.min(
      24000,
      Math.max(0, Math.trunc(c.scannedElements)),
    ),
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
    return { urls: [], svgs: [], locals: [], svgAmbiguousIds: [] };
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
  let httpChars = 0;
  let discoveryTruncated = false;
  if (Array.isArray(item.urls)) {
    discoveryTruncated = item.urls.length > MAX_DISCOVERY_ASSETS;
    for (const raw of item.urls.slice(0, MAX_DISCOVERY_ASSETS)) {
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
      if (parsed) {
        if (
          !discoveryMetadataFits(
            urls.length + locals.length + 1,
            httpChars + parsed.url.length,
          )
        ) {
          discoveryTruncated = true;
          continue;
        }
        httpChars += parsed.url.length;
        urls.push(parsed);
      }
    }
  }
  let total = 0;
  const svgHints: SvgHint[] = [];
  const svgAmbiguousIds = Array.isArray(item.svgAmbiguousIds)
    ? [
        ...new Set(
          item.svgAmbiguousIds
            .slice(0, 4096)
            .filter(
              (id): id is string =>
                typeof id === "string" && /^[\w.-]{1,128}$/.test(id),
            ),
        ),
      ]
    : [];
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
    svgAmbiguousIds,
    ...(Array.isArray(item.media) ? { media: parseDomMedia(item.media) } : {}),
    ...(Array.isArray(item.svgHints) ? { svgHints } : {}),
    ...(coverage ? { coverage } : {}),
    ...(discoveryTruncated ? { discoveryTruncated: true } : {}),
  };
}

/** Bounded, document-local exclusions; never a claim about a server's intent. */
export function parseSuppressedImageUrls(
  value: unknown,
  origin: string,
): string[] {
  if (!Array.isArray(value)) return [];
  const urls = new Set<string>();
  let chars = 0;
  for (const raw of value.slice(0, 1000)) {
    const item = parseDomImage({ url: raw, source: "dom" });
    if (
      item &&
      new URL(item.url).origin !== origin &&
      !urls.has(item.url) &&
      discoveryMetadataFits(urls.size + 1, chars + item.url.length)
    ) {
      urls.add(item.url);
      chars += item.url.length;
    }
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
