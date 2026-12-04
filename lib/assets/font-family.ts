import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";

export interface FontFamilyCard {
  key: string;
  asset: Asset;
  members: Asset[];
  family?: string;
}

function familyKey(asset: Asset): string | null {
  const face = asset.fontFace;
  if (
    asset.category !== "font" ||
    !face ||
    !face.family.trim() ||
    !face.origin ||
    assetTrust(asset) !== "verified"
  )
    return null;
  return JSON.stringify([face.origin, face.family.trim().normalize("NFC")]);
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
    const family = familyKey(asset);
    const face = asset.fontFace;
    if (!family || !face) {
      cards.push({ key: `asset:${asset.id}`, asset, members: [asset] });
      continue;
    }
    const existing = groups.get(family);
    if (existing) {
      existing.members.push(asset);
      continue;
    }
    const card: FontFamilyCard = {
      key: `asset:${asset.id}`,
      asset,
      members: [asset],
      family: face.family.trim(),
    };
    groups.set(family, card);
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
