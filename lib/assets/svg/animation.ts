import type { SvgMotion } from "./types";

const RECONSTRUCTED_ANIMATED_PROPERTIES = new Set([
  "opacity",
  "stroke-opacity",
  "fill-opacity",
  "stroke-width",
  "stroke-dashoffset",
]);

// Safe graphical SVG attributes that declarative <animate>/<set>/<animateTransform>
// may target. URL-bearing, script, event, style, and namespace attributes are excluded.
const SAFE_ANIMATABLE_ATTRIBUTES = new Set([
  "opacity",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "color",
  "stop-color",
  "stop-opacity",
  "flood-color",
  "flood-opacity",
  "lighting-color",
  "visibility",
  "display",
  "transform",
  "d",
  "points",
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
  "fx",
  "fy",
  "fr",
  "width",
  "height",
  "offset",
  "viewBox",
  "stdDeviation",
  "dx",
  "dy",
  "scale",
  "baseFrequency",
  "surfaceScale",
  "specularConstant",
  "specularExponent",
  "diffuseConstant",
  "k1",
  "k2",
  "k3",
  "k4",
  "azimuth",
  "elevation",
  "pointsAtX",
  "pointsAtY",
  "pointsAtZ",
  "limitingConeAngle",
  "startOffset",
  "font-size",
  "letter-spacing",
  "rotate",
]);

const SAFE_TIMING_TOKEN =
  /^(?:indefinite|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:h|min|s|ms)?|[\w.-]+\.(?:begin|end)(?:\s*[+-]\s*(?:\d+(?:\.\d+)?|\.\d+)(?:h|min|s|ms)?)?)$/i;

export function safeMotionValue(
  property: string,
  value: unknown,
): string | null {
  if (
    !RECONSTRUCTED_ANIMATED_PROPERTIES.has(property) ||
    typeof value !== "string"
  ) {
    return null;
  }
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
    !RECONSTRUCTED_ANIMATED_PROPERTIES.has(property) ||
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration < 100 ||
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

export function isSafeTimingList(value: string): boolean {
  const parts = value
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  return (
    parts.length > 0 && parts.every((part) => SAFE_TIMING_TOKEN.test(part))
  );
}

export function isSafeAnimationValue(value: string): boolean {
  if (
    /javascript\s*:|vbscript\s*:|data\s*:/i.test(value) ||
    value.includes("\\")
  ) {
    return false;
  }
  if (/url\s*\(/i.test(value)) {
    const matches = [...value.matchAll(/url\(([^)]*)\)/gi)];
    return (
      matches.length > 0 &&
      matches.every((m) => /^\s*['"]?#[\w.-]+['"]?\s*$/.test(m[1] ?? ""))
    );
  }
  return true;
}

export function validateAnimationElement(element: Element): {
  safe: boolean;
  reason?: string;
} {
  const tag = element.localName;
  if (tag === "mpath") {
    const href =
      element.getAttribute("href") ?? element.getAttribute("xlink:href") ?? "";
    if (!/^#[\w.-]+$/.test(href.trim())) {
      return { safe: false, reason: "unsafe_mpath_href" };
    }
    return { safe: true };
  }

  for (const attr of element.attributes) {
    const name = attr.localName.toLowerCase();
    if (name.startsWith("on")) {
      return { safe: false, reason: "animation_event_handler" };
    }
    if (
      name === "href" ||
      name === "xlink:href" ||
      name === "src" ||
      name === "style"
    ) {
      return { safe: false, reason: "animation_forbidden_attribute" };
    }
  }

  const attrName = element.getAttribute("attributeName")?.trim();
  if (tag === "animate" || tag === "set" || tag === "animateTransform") {
    if (!attrName || !SAFE_ANIMATABLE_ATTRIBUTES.has(attrName)) {
      return { safe: false, reason: "unsafe_animated_attribute" };
    }
    if (tag === "animateTransform" && attrName !== "transform") {
      return { safe: false, reason: "unsafe_animated_transform_attribute" };
    }
  }

  for (const timingAttr of ["begin", "end"] as const) {
    const timing = element.getAttribute(timingAttr);
    if (timing !== null && timing.trim() !== "" && !isSafeTimingList(timing)) {
      return { safe: false, reason: "unsafe_animation_timing" };
    }
  }

  for (const valAttr of ["values", "from", "to", "by"] as const) {
    const val = element.getAttribute(valAttr);
    if (val !== null && !isSafeAnimationValue(val)) {
      return { safe: false, reason: "unsafe_animation_value" };
    }
  }

  return { safe: true };
}

// Strict validator for reconstructed WAAPI <animate> elements.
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
