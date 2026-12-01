export type ImageFormat = "png" | "jpeg" | "webp" | "avif" | "gif" | "svg";

export type AssetFormat = ImageFormat | "unknown";

export type AssetCategory = "image" | "animation" | "vector";

export interface AssetClassification {
  format: AssetFormat;
  category: AssetCategory;
}

export type AssetSource = "network" | "dom" | "background" | "inline" | "data" | "blob";

export interface Asset extends AssetClassification {
  id: number;
  name: string;
  size: number | null;
  readable?: boolean;
  sources: AssetSource[];
}
