import type { ImageFormat } from "../../types/asset";
import { MAX_ASSET_BYTES } from "./resource";
import {
  FILTER_PRIMITIVES,
  safeEffectProperty,
  safeFilterElement,
} from "./svg-effects";
import { safeSvgAnimation } from "./svg-style";

const MIME: Record<ImageFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  svg: "image/svg+xml",
};

export function decodeAssetBytes(
  content: string,
  encoding: string,
  format: ImageFormat,
): Uint8Array<ArrayBuffer> {
  if (encoding === "base64") {
    if (content.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4) {
      throw new Error("oversize");
    }
    const binary = atob(content);
    if (binary.length === 0 || binary.length > MAX_ASSET_BYTES) {
      throw new Error("oversize");
    }
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  }
  if (encoding !== "" || format !== "svg" || content.length > MAX_ASSET_BYTES) {
    throw new Error("unsupported");
  }
  const bytes = new TextEncoder().encode(content);
  if (bytes.length === 0 || bytes.length > MAX_ASSET_BYTES) {
    throw new Error("oversize");
  }
  return bytes;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

export function matchesRasterSignature(
  bytes: Uint8Array,
  format: Exclude<ImageFormat, "svg">,
): boolean {
  switch (format) {
    case "png":
      return [137, 80, 78, 71, 13, 10, 26, 10].every(
        (value, index) => bytes[index] === value,
      );
    case "jpeg":
      return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case "gif":
      return ["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6));
    case "webp":
      return ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
    case "avif": {
      if (bytes.length < 16 || ascii(bytes, 4, 4) !== "ftyp") return false;
      const end = Math.min(
        bytes.length,
        new DataView(bytes.buffer, bytes.byteOffset).getUint32(0),
        256,
      );
      if (["avif", "avis"].includes(ascii(bytes, 8, 4))) return true;
      for (let offset = 16; offset + 4 <= end; offset += 4) {
        if (["avif", "avis"].includes(ascii(bytes, offset, 4))) return true;
      }
      return false;
    }
  }
}

// Static SVG presentation subset. Never inject captured markup into the DOM.
const SVG_ELEMENTS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "title",
  "desc",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "pattern",
  "marker",
  "animate",
  "filter",
  ...FILTER_PRIMITIVES,
]);
const SVG_ATTRIBUTES = new Set([
  "xmlns",
  "xmlns:xlink",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "transform",
  "id",
  "class",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "clip-path",
  "clip-rule",
  "mask",
  "gradientUnits",
  "gradientTransform",
  "offset",
  "stop-color",
  "stop-opacity",
  "spreadMethod",
  "fx",
  "fy",
  "fr",
  "preserveAspectRatio",
  "font-family",
  "font-size",
  "font-weight",
  "text-anchor",
  "dominant-baseline",
  "href",
  "xlink:href",
  "role",
  "aria-label",
  "aria-hidden",
  "version",
  "color",
  "style",
  "vector-effect",
  "shape-rendering",
  "paint-order",
  "display",
  "visibility",
  "overflow",
  "stroke-miterlimit",
  "font-style",
  "letter-spacing",
  "alignment-baseline",
  "dx",
  "dy",
  "rotate",
  "textLength",
  "lengthAdjust",
  "focusable",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "maskUnits",
  "maskContentUnits",
  "clipPathUnits",
  "markerUnits",
  "markerWidth",
  "markerHeight",
  "refX",
  "refY",
  "orient",
  "marker-start",
  "marker-mid",
  "marker-end",
  "filter",
  "mask-type",
  "mix-blend-mode",
  "isolation",
]);

const STYLE_PROPERTIES = new Set([
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "opacity",
  "color",
  "display",
  "visibility",
  "vector-effect",
  "shape-rendering",
  "paint-order",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-anchor",
  "clip-path",
  "clip-rule",
  "mask",
  "stop-color",
  "stop-opacity",
  "filter",
  "mask-type",
  "mix-blend-mode",
  "isolation",
]);

export function safeSvgStyle(value: string): boolean {
  if (value.length > 4096 || /[\\{}<>@]|\/\*/.test(value)) return false;
  return value.split(";").every((declaration) => {
    if (!declaration.trim()) return true;
    const colon = declaration.indexOf(":");
    if (colon < 0) return false;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const raw = declaration.slice(colon + 1).trim();
    const effect = safeEffectProperty(property, raw);
    if (effect !== undefined) return effect;
    return (
      STYLE_PROPERTIES.has(property) &&
      !!raw &&
      !/javascript\s*:|data\s*:|var\s*\(|attr\s*\(/i.test(raw) &&
      (!/url\s*\(/i.test(raw) || /^url\(\s*#[\w.-]+\s*\)$/.test(raw))
    );
  });
}

export function validateStaticSvg(bytes: Uint8Array): boolean {
  if (bytes.length > 512 * 1024) return false;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const xml = text.replace(/^\s*<\?xml\s+[^?]*\?>/i, "");
  if (/<!|<\?/i.test(xml.replace(/<!--[\s\S]*?-->/g, ""))) return false;
  const parsed = new DOMParser().parseFromString(xml, "image/svg+xml");
  const root = parsed.documentElement;
  if (
    root.localName !== "svg" ||
    root.namespaceURI !== "http://www.w3.org/2000/svg"
  ) {
    return false;
  }
  const elements = parsed.getElementsByTagName("*");
  if (elements.length > 5000) return false;
  let animations = 0;
  let filters = 0;
  let primitives = 0;
  for (const element of elements) {
    if (
      element.namespaceURI !== "http://www.w3.org/2000/svg" ||
      !SVG_ELEMENTS.has(element.localName)
    ) {
      return false;
    }
    if (element.localName === "filter") {
      if (++filters > 16 || !safeFilterElement(element)) return false;
      continue;
    }
    if (FILTER_PRIMITIVES.has(element.localName)) {
      if (++primitives > 128 || !safeFilterElement(element)) return false;
      continue;
    }
    if (element.localName === "animate") {
      if (++animations > 12 || !safeSvgAnimation(element)) return false;
      continue;
    }
    for (const attr of element.attributes) {
      if (!SVG_ATTRIBUTES.has(attr.name)) return false;
      const effect = safeEffectProperty(attr.name, attr.value);
      if (effect !== undefined && !effect) return false;
      if (attr.name === "style") {
        if (!safeSvgStyle(attr.value)) return false;
        continue;
      }
      if (attr.name === "xmlns" && attr.value !== "http://www.w3.org/2000/svg")
        return false;
      if (
        attr.name === "xmlns:xlink" &&
        attr.value !== "http://www.w3.org/1999/xlink"
      )
        return false;
      if (attr.localName === "href" && !/^#[\w.-]+$/.test(attr.value))
        return false;
      if (
        /url\s*\(/i.test(attr.value) &&
        !/^url\(\s*#[\w.-]+\s*\)$/.test(attr.value)
      ) {
        return false;
      }
      if (/\\|javascript\s*:|data\s*:/i.test(attr.value)) return false;
    }
  }
  return true;
}

export function createAssetBlob(
  content: string,
  encoding: string,
  format: ImageFormat,
): Blob {
  return validatedImageBlob(
    decodeAssetBytes(content, encoding, format),
    format,
  );
}

export function validatedImageBlob(
  bytes: Uint8Array<ArrayBuffer>,
  format: ImageFormat,
): Blob {
  if (bytes.length === 0 || bytes.length > MAX_ASSET_BYTES) {
    throw new Error("oversize");
  }
  const valid =
    format === "svg"
      ? validateStaticSvg(bytes)
      : matchesRasterSignature(bytes, format);
  if (!valid) {
    throw new Error(format === "svg" ? "svgUnsupported" : "unsupported");
  }
  return new Blob([bytes], { type: MIME[format] });
}
