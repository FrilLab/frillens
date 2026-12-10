import type { Asset, FontFormat } from "../../types/asset";
import type { FontDetails } from "../../types/font";
import { assetTrust } from "./asset-trust";
import { isFontFormat } from "./font";
import { sanitizeLeafFilename } from "./resource";

type NameDetails = Pick<FontDetails, "family" | "style" | "weight">;

/** Metadata is untrusted text even after the font container is validated.
 * Never interpret it as a path or URL, and always retain the true extension.
 */
export function fontFilename(
  details: NameDetails,
  format: FontFormat,
): string | undefined {
  const token = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/\p{Mark}/gu, "")
      .replace(/[^a-zA-Z0-9-]/g, "");
  const family = token(details.family.slice(0, 256));
  if (!/[a-zA-Z0-9]/.test(family)) return undefined;
  const style = token(details.style.slice(0, 128));
  const regular = !style || /^(regular|normal|book)$/i.test(style);
  const suffix =
    regular && details.weight !== 400 && details.weight > 0
      ? String(details.weight)
      : regular
        ? ""
        : style;
  const duplicate =
    suffix && family.toLowerCase().endsWith(suffix.toLowerCase());
  const stem = (suffix && !duplicate ? `${family}-${suffix}` : family).slice(
    0,
    85,
  );
  return sanitizeLeafFilename(`${stem}.${format}`, `font.${format}`);
}

/** Naming is presentation only: never modify source identity or trust. */
export function assetDisplayName(asset: Asset): string {
  if (
    asset.category !== "font" ||
    !isFontFormat(asset.format) ||
    !asset.fontFace ||
    assetTrust(asset) !== "verified"
  )
    return asset.name;
  return fontFilename(asset.fontFace, asset.format) ?? asset.name;
}
