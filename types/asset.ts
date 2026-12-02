import type { SvgDiagnostic, SvgStatus } from "../lib/assets/svg/types";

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
  animated?: boolean;
  readable?: boolean;
  svgOriginal?: string;
  svgReconstructed?: string;
  svgAnimationReconstructed?: boolean;
  status?: SvgStatus;
  diagnostic?: SvgDiagnostic;
  formatConfidence?: "inferred" | "confirmed";
  revision?: number;
  sources: AssetSource[];
}
