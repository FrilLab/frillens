import type {
  ColorFilter,
  ColorGroup,
  ColorPalette,
  ColorSnapshot,
  ColorSort,
  PaletteColor,
} from "../../types/color";
import { formatColor } from "./color-export";
import { type ExtractedColors, extractColors } from "./color-value";

/** Most-used colors are kept when a page exceeds this retained palette size. */
export const MAX_PALETTE_COLORS = 512;
const MAX_VARIABLES_PER_COLOR = 16;
const MAX_CACHED_VALUES = 8192;

const PROPERTY_GROUPS: ReadonlyMap<string, ColorGroup> = new Map([
  ["color", "text"],
  ["text-decoration-color", "text"],
  ["background-color", "background"],
  ["background-image", "background"],
  ["border-color", "border"],
  ["border-top-color", "border"],
  ["border-right-color", "border"],
  ["border-bottom-color", "border"],
  ["border-left-color", "border"],
  ["outline-color", "border"],
  ["fill", "svg"],
  ["stroke", "svg"],
  ["text-shadow", "effects"],
  ["box-shadow", "effects"],
]);

export const COLOR_PROPERTIES: ReadonlySet<string> = new Set(
  PROPERTY_GROUPS.keys(),
);

export const EMPTY_PALETTE: ColorPalette = {
  colors: [],
  skipped: 0,
  limited: false,
};

/** Parse results are pure, so repeated polls only parse newly seen values. */
export function createColorExtractor() {
  const cache = new Map<string, ExtractedColors>();
  return {
    extract(value: string): ExtractedColors {
      const known = cache.get(value);
      if (known) return known;
      const extracted = extractColors(value);
      if (cache.size >= MAX_CACHED_VALUES) cache.clear();
      cache.set(value, extracted);
      return extracted;
    },
    clear: () => cache.clear(),
  };
}

function remember(names: string[], name: string) {
  if (names.length < MAX_VARIABLES_PER_COLOR && !names.includes(name))
    names.push(name);
}

/**
 * Merge page observations by normalized color. `usageCount` adds one for each
 * rendered element (or pseudo-element) and property, however often the color
 * repeats inside that one value. Fully transparent colors are excluded.
 */
export function buildPalette(
  snapshot: ColorSnapshot,
  extract: (value: string) => ExtractedColors = extractColors,
): ColorPalette {
  const colors = new Map<string, PaletteColor>();
  let skipped = 0;
  const entry = (color: ExtractedColors["colors"][number]) => {
    let item = colors.get(color.key);
    if (!item) {
      item = {
        ...color,
        usageCount: 0,
        properties: [],
        groups: [],
        variables: [],
        declaredBy: [],
      };
      colors.set(color.key, item);
    }
    return item;
  };

  for (const { property, value, count } of snapshot.observations) {
    const group = PROPERTY_GROUPS.get(property);
    if (!group) continue;
    const extracted = extract(value);
    if (extracted.skipped) skipped++;
    for (const color of extracted.colors) {
      if (color.alpha === 0) continue;
      const item = entry(color);
      item.usageCount += count;
      if (!item.properties.includes(property)) item.properties.push(property);
      if (!item.groups.includes(group)) item.groups.push(group);
    }
  }
  for (const { name, value } of snapshot.variables) {
    const extracted = extract(value);
    if (extracted.skipped) skipped++;
    for (const color of extracted.colors) {
      if (color.alpha > 0) remember(entry(color).declaredBy, name);
    }
  }
  // A var() reference counts only when its color is part of the used value.
  for (const { name, value, computed } of snapshot.uses) {
    const used = new Set(extract(computed).colors.map(({ key }) => key));
    for (const { key } of extract(value).colors) {
      const item = used.has(key) ? colors.get(key) : undefined;
      if (item?.usageCount) remember(item.variables, name);
    }
  }

  const ordered = sortColors([...colors.values()], "usage");
  for (const item of ordered) {
    item.properties.sort();
    item.variables.sort();
    item.declaredBy.sort();
  }
  return {
    colors: ordered.slice(0, MAX_PALETTE_COLORS),
    skipped,
    limited: snapshot.limited || ordered.length > MAX_PALETTE_COLORS,
  };
}

/** Only `variables` includes colors that no rendered element uses. */
export function filterColors(
  colors: readonly PaletteColor[],
  filter: ColorFilter,
): PaletteColor[] {
  return colors.filter((color) => {
    if (filter === "variables")
      return color.variables.length > 0 || color.declaredBy.length > 0;
    return (
      color.usageCount > 0 &&
      (filter === "all" || color.groups.includes(filter))
    );
  });
}

const byKey = (a: PaletteColor, b: PaletteColor) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

export function sortColors(
  colors: readonly PaletteColor[],
  sort: ColorSort,
): PaletteColor[] {
  return [...colors].sort((a, b) => {
    if (sort === "usage") return b.usageCount - a.usageCount || byKey(a, b);
    if (sort === "hue" && a.hue !== b.hue) {
      // Neutrals have no meaningful hue and follow the color wheel.
      if (a.hue === null) return 1;
      if (b.hue === null) return -1;
      return a.hue - b.hue;
    }
    return b.lightness - a.lightness || byKey(a, b);
  });
}

/** Match any notation, variable name or property, as in the asset search. */
export function searchColors(
  colors: readonly PaletteColor[],
  query: string,
): PaletteColor[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return [...colors];
  return colors.filter((color) =>
    [
      color.css,
      ...(color.rgb ? (["hex", "rgb", "hsl"] as const) : []).map((format) =>
        formatColor(color, format),
      ),
      ...color.properties,
      ...color.variables,
      ...color.declaredBy,
    ]
      .join("\n")
      .toLowerCase()
      .includes(wanted),
  );
}
