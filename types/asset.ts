export type AssetFormat = "png" | "jpeg" | "webp" | "avif" | "gif" | "svg";

export type AssetCategory = "image" | "animation" | "vector";

export interface AssetClassification {
  format: AssetFormat;
  category: AssetCategory;
}
