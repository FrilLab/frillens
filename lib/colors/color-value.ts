import * as csstree from "css-tree";
import type {
  ColorParseResult,
  ColorSpace,
  NormalizedColor,
} from "../../types/color";
import {
  hslToRgb,
  hwbToRgb,
  type Triplet,
  toXyz,
  xyzToOklab,
  xyzToSrgb,
} from "./color-space";
import { NAMED_COLORS } from "./named-colors";

export const MAX_COLOR_VALUE_CHARS = 4096;

/** Half an 8-bit step: beyond it, rounding to sRGB would visibly clip. */
const SRGB_TOLERANCE = 0.5 / 255;
const NEUTRAL_CHROMA = 0.02;

const COLOR_FUNCTIONS = new Set([
  "rgb",
  "rgba",
  "hsl",
  "hsla",
  "hwb",
  "lab",
  "lch",
  "oklab",
  "oklch",
  "color",
]);
// Valid CSS colors that Chrome normally resolves before exposing a used value.
const UNSUPPORTED_FUNCTIONS = new Set([
  "color-mix",
  "color-contrast",
  "contrast-color",
  "device-cmyk",
]);
const CONTEXT_FUNCTIONS = new Set(["light-dark", "var", "env", "attr"]);
const CONTEXT_KEYWORDS = new Set([
  "currentcolor",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "accentcolor",
  "accentcolortext",
  "activetext",
  "buttonborder",
  "buttonface",
  "buttontext",
  "canvas",
  "canvastext",
  "field",
  "fieldtext",
  "graytext",
  "highlight",
  "highlighttext",
  "linktext",
  "mark",
  "marktext",
  "selecteditem",
  "selecteditemtext",
  "visitedtext",
]);
const PREDEFINED_SPACES: Record<string, ColorSpace> = {
  srgb: "srgb",
  "srgb-linear": "srgb-linear",
  "display-p3": "display-p3",
  "a98-rgb": "a98-rgb",
  "prophoto-rgb": "prophoto-rgb",
  rec2020: "rec2020",
  xyz: "xyz-d65",
  "xyz-d50": "xyz-d50",
  "xyz-d65": "xyz-d65",
};

const UNSUPPORTED: ColorParseResult = { status: "unsupported" };
const UNRESOLVED: ColorParseResult = { status: "unresolved" };
const INVALID: ColorParseResult = { status: "invalid" };

const clamp = (value: number, min = 0, max = 1) =>
  Math.min(max, Math.max(min, value));

/** Plain decimal notation; never exponents, NaN or page-supplied text. */
export function formatNumber(value: number, digits: number): string {
  const text = value.toFixed(digits);
  const trimmed = text.includes(".") ? text.replace(/\.?0+$/, "") : text;
  return trimmed === "-0" ? "0" : trimmed;
}

const hexByte = (value: number) => value.toString(16).padStart(2, "0");

export function toHex(
  rgb: readonly [number, number, number],
  alpha: number,
): string {
  const suffix = alpha < 1 ? hexByte(Math.round(alpha * 255)) : "";
  return `#${rgb.map(hexByte).join("")}${suffix}`;
}

/** CSSOM serialization: shortest decimal that restores the same alpha byte. */
function alphaFromByte(byte: number): number {
  const short = Math.round((byte / 255) * 100) / 100;
  return Math.round(short * 255) === byte
    ? short
    : Math.round((byte / 255) * 1000) / 1000;
}

const positiveHue = (hue: number) => ((hue % 360) + 360) % 360;

function formatSpace(
  space: ColorSpace,
  [a, b, c]: Triplet,
  alpha: number,
): string {
  const suffix = alpha < 1 ? ` / ${formatNumber(alpha, 3)}` : "";
  const list = (digits: readonly [number, number, number]) =>
    [
      formatNumber(a, digits[0]),
      formatNumber(b, digits[1]),
      formatNumber(c, digits[2]),
    ].join(" ");
  if (space === "lab" || space === "lch")
    return `${space}(${list([3, 3, 3])}${suffix})`;
  if (space === "oklab" || space === "oklch")
    return `${space}(${list([4, 4, space === "oklch" ? 3 : 4])}${suffix})`;
  return `color(${space} ${list([4, 4, 4])}${suffix})`;
}

/** Null when a channel is not finite (for example 1e999). */
export function normalizeColor(
  space: ColorSpace,
  channels: Triplet,
  rawAlpha = 1,
): NormalizedColor | null {
  const xyz = toXyz(space, channels);
  const srgb = xyzToSrgb(xyz);
  if (![...channels, ...xyz, ...srgb, rawAlpha].every(Number.isFinite))
    return null;
  const alpha = Math.round(clamp(rawAlpha) * 1000) / 1000;
  const [l, a, b] = xyzToOklab(xyz);
  const chroma = Math.hypot(a, b);
  const perceptual = {
    alpha,
    lightness: clamp(l),
    hue:
      chroma < NEUTRAL_CHROMA
        ? null
        : positiveHue((Math.atan2(b, a) * 180) / Math.PI),
  };
  if (
    srgb.every(
      (value) => value >= -SRGB_TOLERANCE && value <= 1 + SRGB_TOLERANCE,
    )
  ) {
    const rgb: [number, number, number] = [
      Math.round(clamp(srgb[0]) * 255),
      Math.round(clamp(srgb[1]) * 255),
      Math.round(clamp(srgb[2]) * 255),
    ];
    const hex = toHex(rgb, 1);
    return {
      ...perceptual,
      rgb,
      key: `${hex}/${alpha}`,
      css:
        alpha < 1 ? `rgba(${rgb.join(", ")}, ${formatNumber(alpha, 3)})` : hex,
    };
  }
  // Equivalent wide-gamut notations share rounded perceptual coordinates.
  return {
    ...perceptual,
    rgb: null,
    key: `oklab ${[l, a, b].map((value) => formatNumber(value, 3)).join(" ")}/${alpha}`,
    css: formatSpace(space, channels, alpha),
  };
}

function result(color: NormalizedColor | null): ColorParseResult {
  return color ? { status: "ok", color } : INVALID;
}

function parseHash(value: string): ColorParseResult {
  if (!/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return INVALID;
  const full =
    value.length <= 4
      ? [...value].map((digit) => digit + digit).join("")
      : value;
  const byte = (index: number) =>
    Number.parseInt(full.slice(index, index + 2), 16);
  return result(
    normalizeColor(
      "srgb",
      [byte(0) / 255, byte(2) / 255, byte(4) / 255],
      full.length === 8 ? alphaFromByte(byte(6)) : 1,
    ),
  );
}

type Component =
  | { kind: "number" | "percentage" | "angle"; value: number }
  | { kind: "none" };

function component(node: csstree.CssNode): Component | null {
  switch (node.type) {
    case "Number":
      return { kind: "number", value: Number(node.value) };
    case "Percentage":
      return { kind: "percentage", value: Number(node.value) };
    case "Dimension": {
      const scale = {
        deg: 1,
        grad: 0.9,
        rad: 180 / Math.PI,
        turn: 360,
      }[node.unit.toLowerCase()];
      return scale === undefined
        ? null
        : { kind: "angle", value: Number(node.value) * scale };
    }
    case "Identifier":
      return node.name.toLowerCase() === "none" ? { kind: "none" } : null;
    default:
      return null;
  }
}

/** Missing components (`none`) are zero. `full` is the value of 100%. */
function channel(value: Component | undefined, full: number): number {
  if (!value || value.kind === "angle") return Number.NaN;
  if (value.kind === "none") return 0;
  return value.kind === "percentage" ? (value.value / 100) * full : value.value;
}

function hue(value: Component | undefined): number {
  if (!value || value.kind === "percentage") return Number.NaN;
  return value.kind === "none" ? 0 : positiveHue(value.value);
}

function parseFunction(node: csstree.FunctionNode): ColorParseResult {
  const name = node.name.toLowerCase();
  if (UNSUPPORTED_FUNCTIONS.has(name)) return UNSUPPORTED;
  if (CONTEXT_FUNCTIONS.has(name)) return UNRESOLVED;
  if (!COLOR_FUNCTIONS.has(name)) return INVALID;
  const children = node.children.toArray();
  let space: ColorSpace | undefined;
  if (name === "color") {
    const first = children.shift();
    if (first?.type !== "Identifier") return INVALID;
    if (first.name.toLowerCase() === "from") return UNSUPPORTED;
    space = PREDEFINED_SPACES[first.name.toLowerCase()];
    if (!space) return UNSUPPORTED;
  }
  const components: Component[] = [];
  for (const child of children) {
    if (child.type === "Operator") {
      if (child.value.trim() === "," || child.value.trim() === "/") continue;
      return INVALID;
    }
    if (child.type === "Function")
      return child.name.toLowerCase() === "var" ? UNRESOLVED : UNSUPPORTED;
    if (child.type === "Identifier" && child.name.toLowerCase() === "from")
      return UNSUPPORTED;
    const parsed = component(child);
    if (!parsed) return INVALID;
    components.push(parsed);
  }
  if (components.length < 3 || components.length > 4) return INVALID;
  const [c0, c1, c2, c3] = components;
  const alpha = c3 === undefined ? 1 : clamp(channel(c3, 1));
  const at = (value: Component | undefined, full: number) =>
    channel(value, full);
  const unit = (value: Component | undefined) =>
    clamp(channel(value, 100) / 100);
  switch (name) {
    case "rgb":
    case "rgba":
      return result(
        normalizeColor(
          "srgb",
          [
            clamp(at(c0, 255) / 255),
            clamp(at(c1, 255) / 255),
            clamp(at(c2, 255) / 255),
          ],
          alpha,
        ),
      );
    case "hsl":
    case "hsla":
      return result(
        normalizeColor("srgb", hslToRgb([hue(c0), unit(c1), unit(c2)]), alpha),
      );
    case "hwb":
      return result(
        normalizeColor("srgb", hwbToRgb([hue(c0), unit(c1), unit(c2)]), alpha),
      );
    case "lab":
      return result(
        normalizeColor(
          "lab",
          [clamp(at(c0, 100), 0, 100), at(c1, 125), at(c2, 125)],
          alpha,
        ),
      );
    case "lch":
      return result(
        normalizeColor(
          "lch",
          [clamp(at(c0, 100), 0, 100), Math.max(0, at(c1, 150)), hue(c2)],
          alpha,
        ),
      );
    case "oklab":
      return result(
        normalizeColor(
          "oklab",
          [clamp(at(c0, 1)), at(c1, 0.4), at(c2, 0.4)],
          alpha,
        ),
      );
    case "oklch":
      return result(
        normalizeColor(
          "oklch",
          [clamp(at(c0, 1)), Math.max(0, at(c1, 0.4)), hue(c2)],
          alpha,
        ),
      );
    default:
      return space
        ? result(
            normalizeColor(space, [at(c0, 1), at(c1, 1), at(c2, 1)], alpha),
          )
        : INVALID;
  }
}

function parseNode(node: csstree.CssNode): ColorParseResult {
  if (node.type === "Hash") return parseHash(node.value);
  if (node.type === "Function") return parseFunction(node);
  if (node.type !== "Identifier") return INVALID;
  const name = node.name.toLowerCase();
  if (name === "transparent")
    return result(normalizeColor("srgb", [0, 0, 0], 0));
  if (CONTEXT_KEYWORDS.has(name)) return UNRESOLVED;
  const hex = NAMED_COLORS.get(name);
  return hex ? parseHash(hex) : INVALID;
}

function parseValue(value: string): csstree.CssNode[] | null {
  if (!value.trim() || value.length > MAX_COLOR_VALUE_CHARS) return null;
  let failed = false;
  try {
    const ast = csstree.parse(value, {
      context: "value",
      onParseError: () => {
        failed = true;
      },
    });
    return !failed && ast.type === "Value" ? ast.children.toArray() : null;
  } catch {
    return null;
  }
}

/** Parses exactly one CSS `<color>`. */
export function parseColor(value: string): ColorParseResult {
  const nodes = parseValue(value);
  const [node] = nodes ?? [];
  return node && nodes?.length === 1 ? parseNode(node) : INVALID;
}

export interface ExtractedColors {
  /** Each distinct color, including every gradient stop and shadow layer. */
  colors: NormalizedColor[];
  skipped: number;
}

/**
 * Collect colors from a computed color, gradient, shadow or SVG paint value.
 * Keywords such as `inset`, `circle` or `to` are layout syntax, not failures.
 */
export function extractColors(value: string): ExtractedColors {
  const colors = new Map<string, NormalizedColor>();
  let skipped = 0;
  const visit = (nodes: readonly csstree.CssNode[]) => {
    for (const node of nodes) {
      if (node.type === "Function" && /gradient$/i.test(node.name)) {
        visit(node.children.toArray());
        continue;
      }
      if (
        node.type !== "Function" &&
        node.type !== "Identifier" &&
        node.type !== "Hash"
      )
        continue;
      const parsed = parseNode(node);
      if (parsed.status === "ok") colors.set(parsed.color.key, parsed.color);
      else if (parsed.status !== "invalid" || node.type === "Hash") skipped++;
    }
  };
  const nodes = parseValue(value);
  if (nodes) visit(nodes);
  else if (value.trim()) skipped++;
  return { colors: [...colors.values()], skipped };
}
