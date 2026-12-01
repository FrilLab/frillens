export type ImageFormat = "png" | "jpeg" | "webp" | "avif" | "gif" | "svg";

export type TextureFormat = "ktx2" | "hdr";

export type ModelFormat = "glb" | "gltf";

export type AssetFormat = ImageFormat | TextureFormat | ModelFormat | "unknown";

export type AssetCategory = "image" | "animation" | "vector" | "model";

export interface AssetClassification {
  format: AssetFormat;
  category: AssetCategory;
}

export type AssetSource =
  | "network"
  | "dom"
  | "background"
  | "inline"
  | "data"
  | "blob";

export interface Asset extends AssetClassification {
  id: number;
  name: string;
  size: number | null;
  dimensions?: { width: number; height: number };
  readable?: boolean;
  svgOriginal?: string;
  formatConfidence?: "inferred" | "confirmed";
  sources: AssetSource[];
}
