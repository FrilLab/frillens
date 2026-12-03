import type { FontDetails } from "../../types/font";
import { loadCore } from "./loader";

export async function inspectFontCore(
  bytes: Uint8Array,
): Promise<FontDetails | null> {
  const core = await loadCore();
  const font = core.inspect_font(bytes);
  if (!font) return null;
  try {
    const format = font.format();
    if (
      format !== "ttf" &&
      format !== "otf" &&
      format !== "woff" &&
      format !== "woff2"
    )
      return null;
    const axes: FontDetails["axes"] = [];
    for (let axis = 0; axis < Math.min(font.axes_count(), 16); axis++) {
      const [min, defaultValue, max] = font.axis_values(axis);
      const tag = font.axis_tag(axis);
      if (min !== undefined && max !== undefined && defaultValue !== undefined)
        axes.push({ tag, min, default: defaultValue, max });
    }
    return {
      format,
      axes,
      family: font.family(),
      fullName: font.full_name(),
      postscript: font.postscript(),
      ascent: font.ascent(),
      descent: font.descent(),
      width: font.width(),
      style: font.style(),
      license: font.license(),
      glyphs: font.glyphs(),
      weight: font.weight(),
      unitsPerEm: font.units_per_em(),
      sampleCoverage: font.sample_coverage(),
    };
  } finally {
    font.free();
  }
}
