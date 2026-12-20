import type {
  ColorExportFormat,
  ColorFormat,
  PaletteColor,
} from "../../types/color";
import { hslToRgb, rgbToHsl } from "./color-space";
import { formatNumber, toHex } from "./color-value";

function formatHsl(
  rgb: readonly [number, number, number],
  alpha: string | null,
): string {
  const [hue, saturation, lightness] = rgbToHsl([
    rgb[0] / 255,
    rgb[1] / 255,
    rgb[2] / 255,
  ]);
  // Use the shortest notation that restores the exact 8-bit channels.
  for (let digits = 0; ; digits++) {
    const h = formatNumber(hue, digits);
    const s = formatNumber(saturation * 100, digits);
    const l = formatNumber(lightness * 100, digits);
    const restored = hslToRgb([Number(h), Number(s) / 100, Number(l) / 100]);
    if (
      digits >= 3 ||
      restored.every((value, index) => Math.round(value * 255) === rgb[index])
    ) {
      return alpha === null
        ? `hsl(${h}, ${s}%, ${l}%)`
        : `hsla(${h}, ${s}%, ${l}%, ${alpha})`;
    }
  }
}

/** Wide-gamut colors keep their own color space in every requested format. */
export function formatColor(color: PaletteColor, format: ColorFormat): string {
  if (!color.rgb) return color.css;
  const alpha = color.alpha < 1 ? formatNumber(color.alpha, 3) : null;
  switch (format) {
    case "hex":
      return toHex(color.rgb, color.alpha).toUpperCase();
    case "rgb":
      return alpha === null
        ? `rgb(${color.rgb.join(", ")})`
        : `rgba(${color.rgb.join(", ")}, ${alpha})`;
    case "hsl":
      return formatHsl(color.rgb, alpha);
  }
}

export function formatColorList(
  colors: readonly PaletteColor[],
  format: ColorFormat,
): string {
  return colors.map((color) => formatColor(color, format)).join("\n");
}

/** Established names only: verified usage, or the declaration itself. */
export function colorVariableNames(color: PaletteColor): readonly string[] {
  return color.usageCount > 0 ? color.variables : color.declaredBy;
}

function toJson(colors: readonly PaletteColor[]): string {
  return `${JSON.stringify(
    {
      colors: colors.map((color) => {
        const variables = colorVariableNames(color);
        return {
          ...(color.rgb
            ? {
                hex: formatColor(color, "hex"),
                rgb: formatColor(color, "rgb"),
                hsl: formatColor(color, "hsl"),
              }
            : { value: color.css }),
          alpha: color.alpha,
          usageCount: color.usageCount,
          sources: color.properties,
          ...(variables.length ? { variables } : {}),
        };
      }),
    },
    null,
    2,
  )}\n`;
}

/**
 * Names are generated and values are formatted from parsed numbers, so no
 * page-supplied identifier or stylesheet text can reach the output.
 */
function toCss(colors: readonly PaletteColor[]): string {
  const lines = colors.map(
    (color, index) => `  --color-${index + 1}: ${color.css};`,
  );
  return `:root {\n${lines.join("\n")}\n}\n`;
}

export function exportColors(
  colors: readonly PaletteColor[],
  type: ColorExportFormat,
  format: ColorFormat,
): { filename: string; blob: Blob } {
  const [extension, mime, text] =
    type === "json"
      ? (["json", "application/json", toJson(colors)] as const)
      : type === "css"
        ? (["css", "text/css", toCss(colors)] as const)
        : ([
            "txt",
            "text/plain",
            `${formatColorList(colors, format)}\n`,
          ] as const);
  return {
    filename: `frillens-colors.${extension}`,
    blob: new Blob([text], { type: mime }),
  };
}
