export type AssetFormat = "png" | "jpeg" | "webp" | "avif" | "gif" | "svg";

export type AssetCategory = "image" | "animation" | "vector";

export interface AssetClassification {
  format: AssetFormat;
  category: AssetCategory;
}

export type AssetSource = "network" | "dom" | "background" | "inline";

export interface Asset extends AssetClassification {
  id: number;
  name: string;
  size: number | null;
  sources: AssetSource[];
}
