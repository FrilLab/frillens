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

/** Poster-only fallback. The caller must confirm the original raster is blank. */
export function recoverHiddenStroke(root: Element): Blob | null {
  const nodes = [...root.querySelectorAll("*")];
  if (nodes.length !== 1) return null;
  const path = nodes[0];
  if (
    path?.localName !== "path" ||
    root.hasAttribute("style") ||
    path.hasAttribute("style") ||
    path.getAttribute("fill") !== "none" ||
    !path.getAttribute("stroke") ||
    path.getAttribute("stroke") === "none"
  )
    return null;
  const dash = path.getAttribute("stroke-dasharray") ?? "";
  const offset = path.getAttribute("stroke-dashoffset") ?? "";
  const numeric = /^(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/;
  if (!numeric.test(dash) || !numeric.test(offset)) return null;
  const length = Number.parseFloat(dash);
  if (length <= 0 || length > 10000 || Number.parseFloat(offset) !== length)
    return null;
  const clone = root.cloneNode(true) as Element;
  clone.querySelector("path")?.setAttribute("stroke-dashoffset", "0");
  return safeDerivedSvg(clone);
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

function isZeroOpacity(value: string | null): boolean {
  return /^(?:0+(?:\.0*)?|\.0+)%?$/.test(value?.trim() ?? "");
}

function hasHiddenVisibility(node: Element): boolean {
  return (
    isZeroOpacity(node.getAttribute("opacity")) ||
    isZeroOpacity(node.getAttribute("fill-opacity")) ||
    isZeroOpacity(node.getAttribute("stroke-opacity")) ||
    node.getAttribute("visibility") === "hidden" ||
    node.getAttribute("visibility") === "collapse" ||
    node.getAttribute("display") === "none"
  );
}

/** Recover only a whole-icon suppression or a single drawable's explicit
 * presentation state. Never reveal individual hidden layers of a complex SVG.
 * This is a display-only candidate; both alpha samples must confirm recovery. */
function recoverHiddenVisibility(root: Element): Blob | null {
  const nodes = [root, ...root.querySelectorAll("*")];
  if (
    nodes.some(
      (node) =>
        !VISIBILITY_TAGS.has(node.localName) ||
        (node !== root && node.localName === "svg") ||
        ["style", "filter", "mask", "clip-path", "href", "xlink:href"].some(
          (name) => node.hasAttribute(name),
        ) ||
        [...node.attributes].some((attr) => /url\s*\(/i.test(attr.value)),
    )
  )
    return null;

  const shapes = nodes.filter((node) => VISIBILITY_SHAPES.has(node.localName));
  if (!shapes.length) return null;
  const clone = root.cloneNode(true) as Element;
  const target =
    hasHiddenVisibility(root)
      ? clone
      : shapes.length === 1
        ? [...clone.querySelectorAll("*")].find((node) =>
            VISIBILITY_SHAPES.has(node.localName),
          )
        : undefined;
  if (!target) return null;

  let changed = false;
  for (const name of ["opacity", "fill-opacity", "stroke-opacity"]) {
    // Paint opacity is only restored for a single shape; keep the authored
    // paint values (including "none") and all other geometry untouched.
    if (
      (name === "opacity" || shapes.length === 1) &&
      isZeroOpacity(target.getAttribute(name))
    ) {
      target.setAttribute(name, "1");
      changed = true;
    }
  }
  if (["hidden", "collapse"].includes(target.getAttribute("visibility") ?? "")) {
    target.setAttribute("visibility", "visible");
    changed = true;
  }
  if (target.getAttribute("display") === "none") {
    target.setAttribute("display", "inline");
    changed = true;
  }
  return changed ? safeDerivedSvg(clone) : null;
}

/** Only small, simple, audited declarative animations may play automatically.
 * CSS-only animations and complex effects remain static in the grid. */
export function inspectSvgMotion(source: string): {
  animated: boolean;
  playable: boolean;
  poster: Blob | null;
  hiddenStroke: Blob | null;
  hiddenVisibility: Blob | null;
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
  const visibilityCandidate = !animated && nodes.some(hasHiddenVisibility);
  if (!animated && nodes.length !== 2 && !visibilityCandidate)
    return {
      animated: false,
      playable: false,
      poster: null,
      hiddenStroke: null,
      hiddenVisibility: null,
    };
  if (auditSvgTree(root).length || verifyReferenceGraph(root))
    return {
      animated,
      playable: false,
      poster: null,
      hiddenStroke: null,
      hiddenVisibility: null,
    };
  const small =
    new TextEncoder().encode(source).length <=
      MOTION_THUMBNAIL_LIMITS.svgBytes &&
    stats.elementCount <= MOTION_THUMBNAIL_LIMITS.svgElements;
  const playable =
    small &&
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
  if (animated && small && !cssMotion) {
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
  return {
    animated,
    playable,
    poster,
    hiddenStroke: !animated && small ? recoverHiddenStroke(root) : null,
    hiddenVisibility:
      small && visibilityCandidate ? recoverHiddenVisibility(root) : null,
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
  const recovery = motion.hiddenStroke ?? motion.hiddenVisibility;
  if (
    recovery &&
    (await sample(blob, signal)) === false &&
    (await sample(recovery, signal)) === true
  ) {
    poster = recovery;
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
