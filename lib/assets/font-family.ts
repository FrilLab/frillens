import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";

export interface FontFamilyCard {
  key: string;
  asset: Asset;
  members: Asset[];
  family?: string;
}

// Legacy OpenType family names can contain a weight-specific suffix.
// Normalize only when both the validated weight and original filename
// corroborate it. Never infer a family from a filename alone.
const weightSuffixes: Record<number, RegExp> = {
  100: /[ -]+(?:thin|hairline)$/i,
  200: /[ -]+(?:extra[ -]?light|ultra[ -]?light)$/i,
  300: /[ -]+light$/i,
  400: /[ -]+(?:regular|normal)$/i,
  500: /[ -]+medium$/i,
  600: /[ -]+(?:semi[ -]?bold|demi[ -]?bold)$/i,
  700: /[ -]+bold$/i,
  800: /[ -]+(?:extra[ -]?bold|ultra[ -]?bold)$/i,
  900: /[ -]+(?:black|heavy)$/i,
};

function normalizedFamily(asset: Asset): string | null {
  const face = asset.fontFace;
  if (
    asset.category !== "font" ||
    !face ||
    !face.family.trim() ||
    !face.origin ||
    assetTrust(asset) !== "verified"
  )
    return null;
  const family = face.family.trim().normalize("NFC");
  const suffix = weightSuffixes[face.weight];
  if (!suffix) return family;
  const base = family.replace(suffix, "").trim();
  if (!base || base === family) return family;

  const slug = (value: string) =>
    value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const filename = asset.name.replace(/\.(?:woff2?|ttf|otf)$/i, "");
  const stem = filename.replace(
    new RegExp(`[-_](?:${face.weight}${face.weight === 400 ? "|regular|normal" : ""})import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";

export interface FontFamilyCard {
  key: string;
  asset: Asset;
  members: Asset[];
  family?: string;
}

// Legacy OpenType family names can contain a weight-specific suffix.
// Normalize only when both the validated weight and original filename
// corroborate it. Never infer a family from a filename alone.
const weightSuffixes: Record<number, RegExp> = {
  100: /[ -]+(?:thin|hairline)$/i,
  200: /[ -]+(?:extra[ -]?light|ultra[ -]?light)$/i,
  300: /[ -]+light$/i,
  400: /[ -]+(?:regular|normal)$/i,
  500: /[ -]+medium$/i,
  600: /[ -]+(?:semi[ -]?bold|demi[ -]?bold)$/i,
  700: /[ -]+bold$/i,
  800: /[ -]+(?:extra[ -]?bold|ultra[ -]?bold)$/i,
  900: /[ -]+(?:black|heavy)$/i,
};

function normalizedFamily(asset: Asset): string | null {
  const face = asset.fontFace;
  if (
    asset.category !== "font" ||
    !face ||
    !face.family.trim() ||
    !face.origin ||
    assetTrust(asset) !== "verified"
  )
    return null;
  const family = face.family.trim().normalize("NFC");
  const suffix = weightSuffixes[face.weight];
  if (!suffix) return family;
  const base = family.replace(suffix, "").trim();
  if (!base || base === family) return family;

  const slug = (value: string) =>
    value.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const filename = asset.name.replace(/\.(?:woff2?|ttf|otf)$/i, "");
, "i"),
    "",
  );
  const expected = slug(base);
  const actual = slug(stem.replace(/[-_]v\d+(?:[-_][a-z]+)*$/i, ""));
  return expected && stem !== filename && actual === expected ? base : family;
}

function representative(members: Asset[], fallback: Asset): Asset {
  return (
    [...members].sort((a, b) => {
      const score = (asset: Asset) => {
        const face = asset.fontFace;
        if (!face) return Infinity;
        const sample = face.sampleCoverage;
        return (
          (sample.includes("A") && sample.includes("a") ? 0 : 10000) +
          (sample.length ? 0 : 20000) +
          Math.abs(face.weight - 400)
        );
      };
      return score(a) - score(b) || a.id - b.id;
    })[0] ?? fallback
  );
}

/** Only verified, same-source-origin family metadata establishes a group. */
export function fontFamilyCards(assets: readonly Asset[]): FontFamilyCard[] {
  const cards: FontFamilyCard[] = [];
  const groups = new Map<string, FontFamilyCard>();
  for (const asset of assets) {
    const family = normalizedFamily(asset);
    const face = asset.fontFace;
    if (!family || !face) {
      cards.push({ key: `asset:${asset.id}`, asset, members: [asset] });
      continue;
    }
    const key = JSON.stringify([face.origin, family]);
    const existing = groups.get(key);
    if (existing) {
      existing.members.push(asset);
      continue;
    }
    const card: FontFamilyCard = {
      key: `asset:${asset.id}`,
      asset,
      members: [asset],
      family,
    };
    groups.set(key, card);
    cards.push(card);
  }
  for (const card of groups.values()) {
    if (card.members.length > 1) {
      card.asset = representative(card.members, card.asset);
      card.key = `asset:${card.asset.id}`;
    }
  }
  return cards;
}
