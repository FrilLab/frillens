// Bounded local filter subset for design-tool exports. No remote inputs.
const BLEND = new Set([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);

export function safeEffectProperty(
  name: string,
  value: string,
): boolean | undefined {
  switch (name) {
    case "filter":
      return value === "none" || /^url\(\s*#[\w.-]{1,128}\s*\)$/.test(value);
    case "mask-type":
      return value === "luminance" || value === "alpha";
    case "mix-blend-mode":
      return BLEND.has(value);
    case "isolation":
      return value === "auto" || value === "isolate";
    default:
      return undefined;
  }
}

export const FILTER_PRIMITIVES = new Set([
  "feFlood",
  "feColorMatrix",
  "feOffset",
  "feGaussianBlur",
  "feBlend",
  "feComposite",
  "feDropShadow",
  "feMerge",
  "feMergeNode",
]);

function numbers(value: string, min: number, max: number, count: number) {
  if (!value.trim() || value.length > 512) return false;
  const parts = value.trim().split(/[\s,]+/);
  return (
    parts.length <= count &&
    parts.every((part) => {
      const n = Number(part);
      return (
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(part) &&
        Number.isFinite(n) &&
        n >= min &&
        n <= max
      );
    })
  );
}

export function safeFilterAttribute(
  tag: string,
  name: string,
  value: string,
  units: string,
): boolean {
  if (["id", "result", "in", "in2"].includes(name)) {
    return /^[\w.-]{1,128}$/.test(value);
  }
  if (["x", "y", "width", "height"].includes(name)) {
    const percent = value.endsWith("%");
    const limit = percent ? 200 : units === "userSpaceOnUse" ? 2048 : 2;
    return numbers(
      percent ? value.slice(0, -1) : value,
      name === "width" || name === "height" ? 0 : -limit,
      limit,
      1,
    );
  }
  switch (name) {
    case "filterUnits":
    case "primitiveUnits":
      return (
        tag === "filter" &&
        ["userSpaceOnUse", "objectBoundingBox"].includes(value)
      );
    case "color-interpolation-filters":
      return ["auto", "sRGB", "linearRGB"].includes(value);
    case "stdDeviation":
      return (
        ["feGaussianBlur", "feDropShadow"].includes(tag) &&
        numbers(value, 0, units === "userSpaceOnUse" ? 64 : 0.25, 2)
      );
    case "dx":
    case "dy":
      return (
        ["feOffset", "feDropShadow"].includes(tag) &&
        numbers(value, -256, 256, 1)
      );
    case "flood-opacity":
      return numbers(value, 0, 1, 1);
    case "flood-color":
      return /^(?:#[0-9a-f]{3,8}|[a-z]+|rgba?\([0-9.,% /+-]+\))$/i.test(value);
    case "type":
      return (
        tag === "feColorMatrix" &&
        ["matrix", "saturate", "hueRotate", "luminanceToAlpha"].includes(value)
      );
    case "values":
      return tag === "feColorMatrix" && numbers(value, -360, 360, 20);
    case "mode":
      return tag === "feBlend" && BLEND.has(value);
    case "operator":
      return (
        tag === "feComposite" &&
        ["over", "in", "out", "atop", "xor", "arithmetic"].includes(value)
      );
    case "k1":
    case "k2":
    case "k3":
    case "k4":
      return tag === "feComposite" && numbers(value, -16, 16, 1);
    default:
      return false;
  }
}

export function safeFilterElement(element: Element): boolean {
  const tag = element.localName;
  if (tag === "filter") {
    if (
      !["svg", "defs", "g"].includes(element.parentElement?.localName ?? "") ||
      element.children.length > 24 ||
      [...element.children].some(
        (child) => !FILTER_PRIMITIVES.has(child.localName),
      )
    ) {
      return false;
    }
  } else if (tag === "feMergeNode") {
    if (element.parentElement?.localName !== "feMerge") return false;
  } else if (element.parentElement?.localName !== "filter") {
    return false;
  }
  if (tag !== "filter" && tag !== "feMerge" && element.children.length) {
    return false;
  }
  if (
    tag === "feMerge" &&
    [...element.children].some((child) => child.localName !== "feMergeNode")
  ) {
    return false;
  }
  const filter = tag === "filter" ? element : element.closest("filter");
  if (!filter) return false;
  const units =
    tag === "filter"
      ? (filter.getAttribute("filterUnits") ?? "objectBoundingBox")
      : (filter.getAttribute("primitiveUnits") ?? "userSpaceOnUse");
  return [...element.attributes].every(
    (attr) =>
      attr.namespaceURI === null &&
      safeFilterAttribute(tag, attr.name, attr.value, units),
  );
}
