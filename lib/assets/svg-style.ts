import { safeEffectProperty } from "./svg-effects";

// Only visual presentation values, never arbitrary stylesheet source.
export const SVG_VISUAL_PROPERTIES = [
  "color",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "visibility",
  "display",
  "vector-effect",
  "paint-order",
  "shape-rendering",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "clip-path",
  "mask",
  "stop-color",
  "stop-opacity",
  "filter",
  "mask-type",
  "mix-blend-mode",
  "isolation",
] as const;

const properties = new Set<string>(SVG_VISUAL_PROPERTIES);
const animated = new Set([
  "opacity",
  "stroke-opacity",
  "fill-opacity",
  "stroke-width",
  "stroke-dashoffset",
]);

export interface SvgMotion {
  property: string;
  values: string[];
  times: number[];
  duration: number;
  repeat: number;
}

export interface SvgNodeStyle {
  index: number;
  tag: string;
  values: Record<string, string>;
  motion?: SvgMotion[];
}

export function safeVisualValue(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 160) return null;
  if (/url\s*\(/i.test(value)) {
    return /^url\(\s*#[\w.-]{1,128}\s*\)$/.test(value) ? value : null;
  }
  return /^[a-z0-9#.,% ()+-]+$/i.test(value) &&
    !/(?:var|attr)\s*\(/i.test(value)
    ? value
    : null;
}

export function safeMotionValue(
  property: string,
  value: unknown,
): string | null {
  if (!animated.has(property) || typeof value !== "string") return null;
  if (!/^-?\d+(?:\.\d+)?(?:px)?$/.test(value)) return null;
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n) || Math.abs(n) > 10000) return null;
  if (
    property.endsWith("opacity") &&
    (n < 0 || n > 1 || value.endsWith("px"))
  ) {
    return null;
  }
  if (property === "stroke-width" && n < 0) return null;
  return String(n);
}

export function parseSvgMotion(value: unknown): SvgMotion | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const { property, duration, repeat } = raw;
  if (
    typeof property !== "string" ||
    !animated.has(property) ||
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration < 500 ||
    duration > 60000 ||
    typeof repeat !== "number" ||
    !Number.isInteger(repeat) ||
    repeat < 1 ||
    repeat > 20 ||
    !Array.isArray(raw.values) ||
    !Array.isArray(raw.times) ||
    raw.values.length < 2 ||
    raw.values.length > 12 ||
    raw.values.length !== raw.times.length
  ) {
    return null;
  }
  const values = raw.values.map((v) => safeMotionValue(property, v));
  const times = raw.times as unknown[];
  if (
    values.some((v) => v === null) ||
    times[0] !== 0 ||
    times.at(-1) !== 1 ||
    !times.every(
      (v, i) =>
        typeof v === "number" &&
        Number.isFinite(v) &&
        v >= 0 &&
        v <= 1 &&
        (i === 0 || v > Number(times[i - 1])),
    )
  ) {
    return null;
  }
  return {
    property,
    duration,
    repeat,
    values: values as string[],
    times: times as number[],
  };
}

export function parseSvgNodes(value: unknown): SvgNodeStyle[] {
  if (!Array.isArray(value)) return [];
  const result: SvgNodeStyle[] = [];
  const seen = new Set<number>();
  let motionCount = 0;
  for (const item of value.slice(0, 128)) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as Record<string, unknown>;
    const { index, tag } = raw;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= 128 ||
      seen.has(index) ||
      typeof tag !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(tag)
    ) {
      continue;
    }
    const values: Record<string, string> = {};
    if (typeof raw.values === "object" && raw.values !== null) {
      for (const key of properties) {
        const v = safeVisualValue((raw.values as Record<string, unknown>)[key]);
        if (v !== null && safeEffectProperty(key, v) !== false) {
          values[key] = v;
        }
      }
    }
    const motion: SvgMotion[] = [];
    if (Array.isArray(raw.motion)) {
      for (const candidate of raw.motion.slice(0, 3)) {
        if (motionCount >= 12) break;
        const parsed = parseSvgMotion(candidate);
        if (!parsed || motion.some((m) => m.property === parsed.property)) {
          continue;
        }
        motion.push(parsed);
        motionCount += 1;
      }
    }
    seen.add(index);
    result.push({ index, tag, values, ...(motion.length ? { motion } : {}) });
  }
  return result;
}

// The only accepted animation markup is a finite, local numeric animation.
// No href, event timing, arbitrary CSS, or animation of URL-valued attributes.
export function safeSvgAnimation(element: Element): boolean {
  const names = new Set([
    "attributeName",
    "values",
    "keyTimes",
    "dur",
    "repeatCount",
    "calcMode",
  ]);
  if (
    element.children.length ||
    element.textContent?.trim() ||
    !element.parentElement ||
    ![
      "svg",
      "g",
      "path",
      "circle",
      "rect",
      "ellipse",
      "line",
      "polyline",
      "polygon",
      "text",
      "use",
      "tspan",
    ].includes(element.parentElement.localName) ||
    element.attributes.length !== names.size ||
    [...element.attributes].some(
      (a) => !names.has(a.name) || a.namespaceURI !== null,
    ) ||
    element.getAttribute("calcMode") !== "linear"
  ) {
    return false;
  }
  if (
    !/^(?:[1-9]|1[0-9]|20)$/.test(element.getAttribute("repeatCount") ?? "")
  ) {
    return false;
  }
  const dur = element.getAttribute("dur") ?? "";
  if (!/^\d+(?:\.\d+)?ms$/.test(dur)) return false;
  const times = (element.getAttribute("keyTimes") ?? "").split(";");
  if (times.some((v) => !/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(v))) return false;
  return (
    parseSvgMotion({
      property: element.getAttribute("attributeName"),
      values: (element.getAttribute("values") ?? "").split(";"),
      times: times.map(Number),
      duration: Number.parseFloat(dur),
      repeat: Number(element.getAttribute("repeatCount")),
    }) !== null
  );
}
