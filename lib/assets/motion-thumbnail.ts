import type { Asset } from "../../types/asset";
import { openAnimationFrames } from "../rendering/animation-frames";
import { decodeRasterPreview } from "../runtime/native-preview";
import { assetTrust } from "./asset-trust";
import { parseRasterDimensions } from "./dimensions";
import { matchesRasterSignature } from "./signatures";
import { safeMotionValue } from "./svg/animation";
import { parseSvgXml } from "./svg/parse";
import { prepareSvgPipelineFromSource } from "./svg/preview";
import { auditSvgTree, verifyReferenceGraph } from "./svg/security";
import { unescapeCssText } from "./svg/styles";
import { SVG_BUDGETS } from "./svg/types";

export const MOTION_THUMBNAIL_LIMITS = {
  gifBytes: 256 * 1024,
  gifFrames: 60,
  gifFramePixels: 4_000_000,
  svgBytes: 64 * 1024,
  svgElements: 128,
  svgAnimations: 8,
  retainedBytes: 4 * 1024 * 1024,
  retainedCount: 24,
  activeCount: 4,
  activeFramePixels: 8_000_000,
} as const;

export interface MotionThumbnail {
  blob: Blob;
  framePixels: number;
}

export function canPlayMotionThumbnail(asset: Asset): boolean {
  return (
    assetTrust(asset) === "verified" &&
    !asset.declaredImage &&
    !asset.semantic?.isTexture &&
    !asset.textureUsage?.length &&
    ((asset.format === "gif" &&
      (asset.category === "image" || asset.category === "animation")) ||
      (asset.format === "svg" && asset.category === "vector"))
  );
}

export function gifMotionCost(bytes: Uint8Array): number | null {
  if (
    !bytes.length ||
    bytes.length > MOTION_THUMBNAIL_LIMITS.gifBytes ||
    !matchesRasterSignature(bytes, "gif")
  )
    return null;
  const info = parseRasterDimensions(bytes, "gif");
  if (
    info?.animated !== true ||
    !info.frames ||
    info.frames > MOTION_THUMBNAIL_LIMITS.gifFrames ||
    info.width > 1024 ||
    info.height > 1024 ||
    info.width <= 0 ||
    info.height <= 0
  )
    return null;
  const pixels = info.width * info.height * info.frames;
  return pixels <= MOTION_THUMBNAIL_LIMITS.gifFramePixels ? pixels : null;
}

/** Decode every admitted GIF frame before allowing native automatic playback.
 * No decoded frame arrays are retained by the thumbnail cache. */
export async function prepareGifMotion(
  blob: Blob,
  signal: AbortSignal,
): Promise<MotionThumbnail | null> {
  if (blob.type !== "image/gif" || blob.size > MOTION_THUMBNAIL_LIMITS.gifBytes)
    return null;
  const cost = gifMotionCost(new Uint8Array(await blob.arrayBuffer()));
  signal.throwIfAborted();
  if (cost === null) return null;
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  let frames: Awaited<ReturnType<typeof openAnimationFrames>>["frames"] = null;
  try {
    ({ frames } = await openAnimationFrames(blob, lifetime));
    if (!frames) return null;
    for (let index = 0; index < frames.count; index++) {
      lifetime.throwIfAborted();
      await frames.read(index, lifetime);
    }
    lifetime.throwIfAborted();
    return { blob, framePixels: cost };
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    frames?.close();
  }
}

const MOTION_TAGS = new Set([
  "animate",
  "animateTransform",
  "animateMotion",
  "set",
]);
const LIGHT_TAGS = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "rect",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "title",
  "desc",
  "animate",
  "animateTransform",
  "set",
]);

function safeDerivedSvg(root: Element): Blob | null {
  try {
    const source = new XMLSerializer().serializeToString(root);
    const result = prepareSvgPipelineFromSource(source);
    return result.exportDecision.mode === "original"
      ? result.previewBlob
      : null;
  } catch {
    return null;
  }
}

const VISIBILITY_SHAPES = new Set([
  "path",
  "circle",
  "rect",
  "ellipse",
  "line",
  "polyline",
  "polygon",
]);
const VISIBILITY_TAGS = new Set([
  ...VISIBILITY_SHAPES,
  "svg",
  "g",
  "title",
  "desc",
]);

type SuppressionKind =
  | "opacity"
  | "visibility"
  | "display"
  | "fill-opacity"
  | "stroke-opacity";

interface ShapePaint {
  hasFill: boolean;
  hasStroke: boolean;
}

const DISALLOWED_RECOVERY_ATTRS = [
  "style",
  "filter",
  "mask",
  "clip-path",
  "href",
  "xlink:href",
] as const;

function isZeroOpacity(value: string | null): boolean {
  return /^(?:0+(?:\.0*)?|\.0+)%?$/.test(value?.trim() ?? "");
}

function isZeroLength(value: string | null): boolean {
  return /^(?:0+(?:\.0*)?|\.0+)(?:px|em|rem|ex|ch|pt|pc|in|cm|mm|%)?$/i.test(
    value?.trim() ?? "",
  );
}

function isHiddenVisibilityValue(value: string | null): boolean {
  const normalized = value?.trim();
  return normalized === "hidden" || normalized === "collapse";
}

function isNoneDisplayValue(value: string | null): boolean {
  return value?.trim() === "none";
}

function isNonePaint(value: string | null): boolean {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (!normalized || normalized.length > 64) return false;
  if (normalized === "none" || normalized === "transparent") return true;
  if (/^#[0-9a-f]{3}0$|^#[0-9a-f]{6}00$/.test(normalized)) return true;
  if (
    (normalized.startsWith("rgba(") || normalized.startsWith("hsla(")) &&
    normalized.endsWith(")")
  ) {
    const parts = normalized.slice(5, -1).split(",");
    return parts.length === 4 && isZeroOpacity(parts[3] ?? null);
  }
  if (
    (normalized.startsWith("rgb(") || normalized.startsWith("hsl(")) &&
    normalized.endsWith(")")
  ) {
    const parts = normalized.slice(4, -1).split("/");
    return parts.length === 2 && isZeroOpacity(parts[1] ?? null);
  }
  return false;
}

function hasHiddenVisibility(node: Element): boolean {
  return (
    isZeroOpacity(node.getAttribute("opacity")) ||
    isZeroOpacity(node.getAttribute("fill-opacity")) ||
    isZeroOpacity(node.getAttribute("stroke-opacity")) ||
    isHiddenVisibilityValue(node.getAttribute("visibility")) ||
    isNoneDisplayValue(node.getAttribute("display"))
  );
}

function isSimpleRecoveryTree(root: Element, nodes: Element[]): boolean {
  return !nodes.some(
    (node) =>
      !VISIBILITY_TAGS.has(node.localName) ||
      (node !== root && node.localName === "svg") ||
      DISALLOWED_RECOVERY_ATTRS.some((name) => node.hasAttribute(name)) ||
      [...node.attributes].some((attr) => /url\s*\(/i.test(attr.value)),
  );
}

function ancestorChain(root: Element, node: Element): Element[] {
  const chain: Element[] = [];
  let current: Element | null = node;
  while (current) {
    chain.push(current);
    if (current === root) break;
    current = current.parentElement;
  }
  return chain.reverse();
}

function inheritedAttribute(chain: Element[], name: string): string | null {
  for (let index = chain.length - 1; index >= 0; index--) {
    const raw = chain[index]?.getAttribute(name);
    if (raw === null || raw === undefined) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "inherit") continue;
    return trimmed;
  }
  return null;
}

function resolvePaintColor(
  chain: Element[],
  name: "fill" | "stroke",
  fallback: string,
): string {
  const value = inheritedAttribute(chain, name) ?? fallback;
  if (value.toLowerCase() === "currentcolor") {
    return inheritedAttribute(chain, "color") ?? "black";
  }
  return value;
}

function describeShapePaint(chain: Element[]): ShapePaint {
  const hasFill = !isNonePaint(resolvePaintColor(chain, "fill", "black"));
  const strokeColor = resolvePaintColor(chain, "stroke", "none");
  const strokeWidth = inheritedAttribute(chain, "stroke-width");
  const hasStroke =
    !isNonePaint(strokeColor) &&
    (strokeWidth === null || !isZeroLength(strokeWidth));
  return { hasFill, hasStroke };
}

function shapeSuppressions(
  chain: Element[],
  paint: ShapePaint,
): Set<SuppressionKind> {
  const suppressions = new Set<SuppressionKind>();
  for (const node of chain) {
    if (isZeroOpacity(node.getAttribute("opacity")))
      suppressions.add("opacity");
    if (isNoneDisplayValue(node.getAttribute("display")))
      suppressions.add("display");
  }
  if (isHiddenVisibilityValue(inheritedAttribute(chain, "visibility"))) {
    suppressions.add("visibility");
  }
  const fillOpacityZero = isZeroOpacity(
    inheritedAttribute(chain, "fill-opacity"),
  );
  const strokeOpacityZero = isZeroOpacity(
    inheritedAttribute(chain, "stroke-opacity"),
  );
  const fillSuppressed = !paint.hasFill || fillOpacityZero;
  const strokeSuppressed = !paint.hasStroke || strokeOpacityZero;
  if (fillSuppressed && strokeSuppressed) {
    if (paint.hasFill && fillOpacityZero) suppressions.add("fill-opacity");
    if (paint.hasStroke && strokeOpacityZero)
      suppressions.add("stroke-opacity");
  }
  return suppressions;
}

function restoreSuppression(node: Element, kind: SuppressionKind): boolean {
  if (
    kind === "opacity" ||
    kind === "fill-opacity" ||
    kind === "stroke-opacity"
  ) {
    if (!isZeroOpacity(node.getAttribute(kind))) return false;
    node.setAttribute(kind, "1");
    return true;
  }
  if (kind === "visibility") {
    if (!isHiddenVisibilityValue(node.getAttribute("visibility"))) return false;
    node.setAttribute("visibility", "visible");
    return true;
  }
  if (!isNoneDisplayValue(node.getAttribute("display"))) return false;
  node.setAttribute("display", "inline");
  return true;
}

function commonPrefix(chains: Element[][]): Element[] {
  const first = chains[0];
  if (!first) return [];
  const prefix: Element[] = [];
  for (let depth = 0; depth < first.length; depth++) {
    const candidate = first[depth];
    if (!candidate || !chains.every((chain) => chain[depth] === candidate)) {
      break;
    }
    prefix.push(candidate);
  }
  return prefix;
}

function isDashHiddenPath(
  path: Element,
  chain: Element[],
  paint: ShapePaint,
): boolean {
  if (path.localName !== "path" || paint.hasFill || !paint.hasStroke) {
    return false;
  }
  const dash = inheritedAttribute(chain, "stroke-dasharray") ?? "";
  const offset = inheritedAttribute(chain, "stroke-dashoffset") ?? "";
  const numeric = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/;
  if (!numeric.test(dash) || !numeric.test(offset)) return false;
  const length = Number.parseFloat(dash);
  return length > 0 && length <= 10000 && Number.parseFloat(offset) === length;
}

function applyHiddenStroke(root: Element): boolean {
  const nodes = [root, ...root.querySelectorAll("*")];
  if (!isSimpleRecoveryTree(root, nodes)) return false;
  const shapes = nodes.filter((node) => VISIBILITY_SHAPES.has(node.localName));
  if (!shapes.length) return false;
  const paintables = shapes
    .map((shape) => {
      const chain = ancestorChain(root, shape);
      return { shape, chain, paint: describeShapePaint(chain) };
    })
    .filter(({ paint }) => paint.hasFill || paint.hasStroke);
  if (!paintables.length) return false;
  if (
    !paintables.every(({ shape, chain, paint }) =>
      isDashHiddenPath(shape, chain, paint),
    )
  ) {
    return false;
  }
  for (const { shape } of paintables) {
    shape.setAttribute("stroke-dashoffset", "0");
  }
  return true;
}

/** Poster-only fallback. The caller must confirm the original raster is blank. */
export function recoverHiddenStroke(root: Element): Blob | null {
  const clone = root.cloneNode(true) as Element;
  return applyHiddenStroke(clone) ? safeDerivedSvg(clone) : null;
}

/** Recover whole-icon visibility suppression in simple audited SVGs without
 * revealing intentionally hidden layers. Shared-ancestor recovery runs first;
 * descendant recovery runs only when every paintable shape remains suppressed
 * and shares the same suppression mechanism (or there is a single paintable
 * shape). Display-only; both alpha samples must confirm recovery. */
function applyHiddenVisibility(root: Element): boolean {
  const nodes = [root, ...root.querySelectorAll("*")];
  if (!isSimpleRecoveryTree(root, nodes)) return false;

  const shapes = nodes.filter((node) => VISIBILITY_SHAPES.has(node.localName));
  if (!shapes.length) return false;

  if (shapes.length === 1) {
    const onlyShape = shapes[0];
    if (!onlyShape) return false;
    const chain = ancestorChain(root, onlyShape);
    const paint = describeShapePaint(chain);
    if (!paint.hasFill && !paint.hasStroke) return false;
    const suppressions = shapeSuppressions(chain, paint);
    const hasExplicitPaintZero =
      isZeroOpacity(inheritedAttribute(chain, "fill-opacity")) ||
      isZeroOpacity(inheritedAttribute(chain, "stroke-opacity"));
    if (suppressions.size === 0 && !hasExplicitPaintZero) return false;
    let changed = false;
    for (const node of chain) {
      for (const kind of [
        "opacity",
        "fill-opacity",
        "stroke-opacity",
        "visibility",
        "display",
      ] as const) {
        if (restoreSuppression(node, kind)) changed = true;
      }
    }
    return changed;
  }

  const paintables = shapes
    .map((shape) => {
      const chain = ancestorChain(root, shape);
      return { shape, chain, paint: describeShapePaint(chain) };
    })
    .filter(({ paint }) => paint.hasFill || paint.hasStroke);

  if (!paintables.length) return false;
  const initialSets = paintables.map(({ chain, paint }) =>
    shapeSuppressions(chain, paint),
  );
  if (initialSets.some((set) => set.size === 0)) {
    return false;
  }

  let changed = false;
  const sharedAncestors = commonPrefix(paintables.map(({ chain }) => chain));
  const firstInitial = initialSets[0];
  const initialSharedKinds = firstInitial
    ? [...firstInitial].filter((kind) =>
        initialSets.every((set) => set.has(kind)),
      )
    : [];
  for (const ancestor of sharedAncestors) {
    for (const kind of initialSharedKinds) {
      if (restoreSuppression(ancestor, kind)) changed = true;
    }
  }

  if (
    changed &&
    paintables.some(
      ({ chain, paint }) => shapeSuppressions(chain, paint).size === 0,
    )
  ) {
    return true;
  }

  if (paintables.length === 1) {
    const only = paintables[0];
    if (!only) return false;
    const remaining = shapeSuppressions(only.chain, only.paint);
    for (const node of only.chain) {
      for (const kind of remaining) {
        if (restoreSuppression(node, kind)) changed = true;
      }
    }
    return changed && shapeSuppressions(only.chain, only.paint).size === 0;
  }

  const remainingSets = paintables.map(({ chain, paint }) =>
    shapeSuppressions(chain, paint),
  );
  const firstRemaining = remainingSets[0];
  if (!firstRemaining) return false;
  const sharedKinds = [...firstRemaining].filter((kind) =>
    remainingSets.every((set) => set.has(kind)),
  );
  if (!sharedKinds.length) return false;

  for (const { chain } of paintables) {
    for (const node of chain) {
      for (const kind of sharedKinds) {
        if (restoreSuppression(node, kind)) changed = true;
      }
    }
  }

  return (
    changed &&
    paintables.some(
      ({ chain, paint }) => shapeSuppressions(chain, paint).size === 0,
    )
  );
}

/** Only small, simple, audited declarative animations may play automatically.
 * CSS-only animations and complex effects remain static in the grid. */
export function inspectSvgMotion(source: string): {
  animated: boolean;
  playable: boolean;
  poster: Blob | null;
  hiddenStroke: Blob | null;
  hiddenVisibility: Blob | null;
  combinedRecovery: Blob | null;
  recoveryCandidates: Blob[];
} {
  const { root, stats } = parseSvgXml(source);
  const nodes = [root, ...root.querySelectorAll("*")];
  const animations = nodes.filter((node) => MOTION_TAGS.has(node.localName));
  const cssMotion = nodes.some((node) =>
    /(?:@(?:-webkit-)?keyframes\b|(?:-webkit-)?animation(?:-[\w-]+)?\s*:|transition(?:-[\w-]+)?\s*:)/i.test(
      unescapeCssText(
        node.localName === "style"
          ? (node.textContent ?? "")
          : (node.getAttribute("style") ?? ""),
      ),
    ),
  );
  const animated = animations.length > 0 || cssMotion;
  const strokeCandidate =
    !animated && nodes.some((node) => node.hasAttribute("stroke-dashoffset"));
  const visibilityCandidate = !animated && nodes.some(hasHiddenVisibility);
  const empty = {
    animated,
    playable: false,
    poster: null,
    hiddenStroke: null,
    hiddenVisibility: null,
    combinedRecovery: null,
    recoveryCandidates: [] as Blob[],
  };
  if (!animated && !strokeCandidate && !visibilityCandidate) return empty;
  const small =
    new TextEncoder().encode(source).length <=
      MOTION_THUMBNAIL_LIMITS.svgBytes &&
    stats.elementCount <= MOTION_THUMBNAIL_LIMITS.svgElements;
  if (!small) return empty;
  if (auditSvgTree(root).length || verifyReferenceGraph(root)) return empty;
  const playable =
    animations.length > 0 &&
    animations.length <= MOTION_THUMBNAIL_LIMITS.svgAnimations &&
    !cssMotion &&
    nodes.every(
      (node) =>
        LIGHT_TAGS.has(node.localName) &&
        !["filter", "mask", "clip-path", "href", "xlink:href"].some((name) =>
          node.hasAttribute(name),
        ) &&
        [...node.attributes].every(
          (attr) =>
            !/url\s*\(|(?:filter|mask|clip-path|box-shadow|text-shadow)\s*:/i.test(
              unescapeCssText(attr.value),
            ),
        ),
    );
  let poster: Blob | null = null;
  if (animated && !cssMotion) {
    const clone = root.cloneNode(true) as Element;
    for (const node of clone.querySelectorAll(
      "animate,animateTransform,animateMotion,set",
    )) {
      const property = node.getAttribute("attributeName") ?? "";
      const values = (node.getAttribute("values") ?? "").split(";");
      const last = values.length > 1 ? values.at(-1) : node.getAttribute("to");
      const value = safeMotionValue(property, last);
      if (value !== null && node.parentElement) {
        node.parentElement.setAttribute(property, value);
        const style = node.parentElement.getAttribute("style");
        if (style) {
          node.parentElement.setAttribute(
            "style",
            `${style};${property}:${value}`,
          );
        }
      }
      node.remove();
    }
    poster = safeDerivedSvg(clone);
  }
  let hiddenStroke: Blob | null = null;
  if (strokeCandidate) {
    const clone = root.cloneNode(true) as Element;
    if (applyHiddenStroke(clone)) hiddenStroke = safeDerivedSvg(clone);
  }
  let hiddenVisibility: Blob | null = null;
  let combinedRecovery: Blob | null = null;
  if (visibilityCandidate) {
    const clone = root.cloneNode(true) as Element;
    if (applyHiddenVisibility(clone)) {
      hiddenVisibility = safeDerivedSvg(clone);
      if (hiddenVisibility && hiddenStroke && applyHiddenStroke(clone)) {
        combinedRecovery = safeDerivedSvg(clone);
      }
    }
  }
  const recoveryCandidates = [
    hiddenStroke,
    hiddenVisibility,
    combinedRecovery,
  ].filter((candidate): candidate is Blob => candidate !== null);
  return {
    animated,
    playable,
    poster,
    hiddenStroke,
    hiddenVisibility,
    combinedRecovery,
    recoveryCandidates,
  };
}

/** Test only a small decoded sample of already validated SVG bytes. */
async function svgHasVisiblePixels(blob: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    await decodeRasterPreview(
      () => {
        image.src = url;
        return image.decode();
      },
      signal,
      8000,
    );
    signal.throwIfAborted();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height || width * height > SVG_BUDGETS.maxDecodedPixels)
      return null;
    const ratio = Math.min(1, 180 / width, 120 / height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    try {
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(
        0,
        0,
        canvas.width,
        canvas.height,
      ).data;
      for (let index = 3; index < pixels.length; index += 4) {
        if (pixels[index]) return true;
      }
      return false;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

/** Shared display-only policy. Source/export bytes are never changed.
 * Unknown or failed alpha sampling preserves the original instead of guessing. */
export async function resolveSvgDisplay(
  blob: Blob,
  signal: AbortSignal,
  sample: (
    blob: Blob,
    signal: AbortSignal,
  ) => Promise<boolean | null> = svgHasVisiblePixels,
) {
  signal.throwIfAborted();
  const motion = inspectSvgMotion(await blob.text());
  signal.throwIfAborted();
  let poster = motion.poster ?? blob;
  if (
    !motion.poster &&
    motion.recoveryCandidates.length > 0 &&
    (await sample(blob, signal)) === false
  ) {
    for (const candidate of motion.recoveryCandidates) {
      signal.throwIfAborted();
      if ((await sample(candidate, signal)) === true) {
        poster = candidate;
        break;
      }
    }
  }
  signal.throwIfAborted();
  return { poster, animated: motion.animated, playable: motion.playable };
}

/** Per-view bounded source retention and active native playback. */
export function createMotionThumbnailBudget() {
  let retainedBytes = 0;
  let retainedCount = 0;
  let activePixels = 0;
  let activeCount = 0;
  const pending = new Set<{
    pixels: number;
    start: () => void;
    active: boolean;
  }>();
  function pump() {
    for (const item of pending) {
      if (item.active) continue;
      if (activeCount >= MOTION_THUMBNAIL_LIMITS.activeCount) break;
      if (
        activePixels + item.pixels >
        MOTION_THUMBNAIL_LIMITS.activeFramePixels
      )
        continue;
      item.active = true;
      activeCount++;
      activePixels += item.pixels;
      item.start();
    }
  }
  return {
    retain(bytes: number): (() => void) | null {
      if (
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        retainedCount >= MOTION_THUMBNAIL_LIMITS.retainedCount ||
        retainedBytes + bytes > MOTION_THUMBNAIL_LIMITS.retainedBytes
      )
        return null;
      retainedBytes += bytes;
      retainedCount++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        retainedBytes -= bytes;
        retainedCount--;
      };
    },
    play(pixels: number, start: () => void): () => void {
      if (
        !Number.isSafeInteger(pixels) ||
        pixels <= 0 ||
        pixels > MOTION_THUMBNAIL_LIMITS.activeFramePixels ||
        pending.size >= MOTION_THUMBNAIL_LIMITS.retainedCount
      )
        return () => {};
      const item = { pixels, start, active: false };
      pending.add(item);
      pump();
      return () => {
        if (!pending.delete(item)) return;
        if (item.active) {
          activeCount--;
          activePixels -= pixels;
        }
        pump();
      };
    },
  };
}

export const motionThumbnailBudget = createMotionThumbnailBudget();
