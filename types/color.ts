/** Color spaces retained when a color cannot be represented in 8-bit sRGB. */
export type ColorSpace =
  | "srgb"
  | "srgb-linear"
  | "display-p3"
  | "a98-rgb"
  | "prophoto-rgb"
  | "rec2020"
  | "xyz-d50"
  | "xyz-d65"
  | "lab"
  | "lch"
  | "oklab"
  | "oklch";

export interface NormalizedColor {
  /** Equal for equivalent notations of one color. */
  key: string;
  /** Canonical CSS text, generated only from parsed numbers. */
  css: string;
  /** 8-bit sRGB channels, or null outside the sRGB gamut. */
  rgb: readonly [number, number, number] | null;
  alpha: number;
  /** OKLab lightness (0–1) and OKLCH hue in degrees; null for neutrals. */
  lightness: number;
  hue: number | null;
}

/**
 * `unresolved` needs page context (currentColor, system colors, var()).
 * `unsupported` is a valid color function this build cannot convert.
 */
export type ColorParseResult =
  | { status: "ok"; color: NormalizedColor }
  | { status: "unresolved" | "unsupported" | "invalid" };

export type ColorGroup = "text" | "background" | "border" | "svg" | "effects";
export type ColorFilter = "all" | ColorGroup | "variables";
export type ColorSort = "usage" | "hue" | "lightness";
export type ColorFormat = "hex" | "rgb" | "hsl";
export type ColorExportFormat = "text" | "json" | "css";

/** One aggregated computed value: `count` rendered boxes use it for `property`. */
export interface ColorObservation {
  property: string;
  value: string;
  count: number;
}

export interface ColorVariable {
  name: string;
  value: string;
}

/** A matched declaration used `var(name)` and `computed` was the result. */
export interface ColorVariableUse extends ColorVariable {
  property: string;
  computed: string;
}

/** Untrusted page data after structural validation. */
export interface ColorSnapshot {
  observations: ColorObservation[];
  variables: ColorVariable[];
  uses: ColorVariableUse[];
  limited: boolean;
}

export interface PaletteColor extends NormalizedColor {
  /** Element/property observations, not pixel coverage. Zero if only declared. */
  usageCount: number;
  properties: string[];
  groups: ColorGroup[];
  /** Custom properties verified to supply this color to a rendered element. */
  variables: string[];
  /** Custom properties that merely resolve to this color. */
  declaredBy: string[];
}

export interface ColorPalette {
  colors: PaletteColor[];
  /** Distinct values that could not be shown as a concrete color. */
  skipped: number;
  limited: boolean;
}
