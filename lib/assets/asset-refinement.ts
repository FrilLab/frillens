import type { Asset } from "../../types/asset";
import { displayAssetSize } from "./metadata";

export type AssetSort =
  | "discovered"
  | "name-asc"
  | "name-desc"
  | "size-asc"
  | "size-desc"
  | "resolution-asc"
  | "resolution-desc"
  | "declared-width-desc"
  | "triangles-desc";

export interface AssetRefinement {
  format: string;
  resolution: string;
  size: string;
  sort: AssetSort;
}

export const DEFAULT_ASSET_REFINEMENT: AssetRefinement = {
  format: "all",
  resolution: "all",
  size: "all",
  sort: "discovered",
};

export function hasAssetFilters(value: AssetRefinement): boolean {
  return (
    value.format !== "all" || value.resolution !== "all" || value.size !== "all"
  );
}

function positive(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** Only image-like assets have comparable pixel dimensions. Never fetch metadata. */
function pixelDimensions(asset: Asset) {
  if (!["image", "animation", "vector"].includes(asset.category)) return null;
  const metadata = asset.advancedMetadata;
  const dimensions =
    asset.dimensions ?? (metadata?.kind === "texture" ? metadata : undefined);
  const width = positive(dimensions?.width);
  const height = positive(dimensions?.height);
  return width !== null && height !== null ? { width, height } : null;
}

function resolutionPixels(asset: Asset): number | null {
  const dimensions = pixelDimensions(asset);
  return dimensions ? positive(dimensions.width * dimensions.height) : null;
}

function byteSize(asset: Asset): number | null {
  const bytes = displayAssetSize(asset);
  return bytes !== null && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

/** Declared by inspected models only. Never fetch metadata to sort. */
function triangles(asset: Asset): number | null {
  const metadata = asset.advancedMetadata;
  return metadata?.kind === "model" ? positive(metadata.triangles) : null;
}

function matchesMinimum(
  value: number | null,
  filter: string,
  multiplier = 1,
): boolean {
  if (filter === "all") return true;
  if (filter === "unknown") return value === null;
  return value !== null && value >= Number(filter) * multiplier;
}

export function matchesAssetRefinement(
  asset: Asset,
  refinement: AssetRefinement,
): boolean {
  if (refinement.format !== "all" && asset.format !== refinement.format)
    return false;
  if (!matchesMinimum(byteSize(asset), refinement.size, 1024)) return false;
  if (refinement.resolution === "all") return true;
  if (!["image", "animation", "vector"].includes(asset.category)) return false;
  const dimensions = pixelDimensions(asset);
  const shortEdge = dimensions
    ? Math.min(dimensions.width, dimensions.height)
    : null;
  return matchesMinimum(shortEdge, refinement.resolution);
}

export function refinementFormats(assets: readonly Asset[]): string[] {
  return [...new Set(assets.map((asset) => asset.format))].sort();
}

/** Missing metadata sorts last in both directions; stable ties keep input order. */
function compareNumber(
  left: number | null,
  right: number | null,
  direction: number,
): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return (left - right) * direction;
}

export function refineAssets(
  assets: readonly Asset[],
  refinement: AssetRefinement,
): Asset[] {
  const visible = assets.filter((asset) =>
    matchesAssetRefinement(asset, refinement),
  );
  if (refinement.sort === "discovered") return visible;
  const direction = refinement.sort.endsWith("-asc") ? 1 : -1;
  if (refinement.sort.startsWith("name-")) {
    const names = new Intl.Collator(undefined, {
      numeric: true,
      sensitivity: "base",
    });
    return visible.sort((a, b) => names.compare(a.name, b.name) * direction);
  }
  const metric =
    refinement.sort === "declared-width-desc"
      ? (asset: Asset) => positive(asset.declaredImage?.width)
      : refinement.sort === "triangles-desc"
        ? triangles
        : refinement.sort.startsWith("size-")
          ? byteSize
          : resolutionPixels;
  return visible.sort((a, b) => compareNumber(metric(a), metric(b), direction));
}
