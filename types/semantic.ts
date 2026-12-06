export type TextureMapType =
  | "base_color"
  | "diffuse"
  | "normal"
  | "roughness"
  | "metalness"
  | "height"
  | "displacement"
  | "ambient_occlusion"
  | "emissive"
  | "specular"
  | "glossiness"
  | "opacity"
  | "bump"
  | "environment"
  | "orm"
  | "packed"
  | "unknown_texture";

export type SemanticRole =
  | "image"
  | "texture_map"
  | "material_preview"
  | "material_thumbnail"
  | "environment_map"
  | "video_poster"
  | "storyboard"
  | "sprite"
  | "thumbnail"
  | "icon";

export type ClassificationConfidence = "confirmed" | "high" | "medium" | "low";

export type ClassificationEvidenceSource =
  | "gltf_reference"
  | "dom_context"
  | "structured_metadata"
  | "filename_url"
  | "related_assets"
  | "pixel_analysis";

export interface ClassificationEvidence {
  source: ClassificationEvidenceSource;
  signal: string;
  weight: number;
  mapType?: TextureMapType;
  role?: SemanticRole;
}

export interface AssetDomContext {
  alt?: string;
  title?: string;
  ariaLabel?: string;
  caption?: string;
  heading?: string;
  contextText?: string;
  pageHeading?: string;
  dataAttrs?: Record<string, string>;
  containerKey?: string;
  isVideoPoster?: boolean;
}

export interface SemanticClassification {
  roles: SemanticRole[];
  textureMapType?: TextureMapType;
  confidence: ClassificationConfidence;
  evidence: ClassificationEvidence[];
  relatedGroupIds?: string[];
  /** True only when classified as a texture or environment map, never material previews/thumbnails. */
  isTexture: boolean;
  /** True when the observed asset appears to be a website preview/thumbnail variant rather than a full original. */
  isPreviewVariant?: boolean;
  resolutionVariant?: string;
}

export interface PixelAnalysisResult {
  sampleWidth: number;
  sampleHeight: number;
  grayscaleRatio: number;
  normalMapLikelihood: number;
  meanR: number;
  meanG: number;
  meanB: number;
  alphaVariance: number;
  suggestedMapType?: TextureMapType;
}

export interface MaterialGroupMap {
  assetId: number;
  revision?: number;
  mapType: TextureMapType;
  confidence: ClassificationConfidence;
  isPreviewVariant?: boolean;
  resolutionVariant?: string;
  dimensions?: { width: number; height: number };
}

export interface MaterialResolutionVariant {
  label: string;
  assetIds: number[];
}

export interface MaterialGroup {
  id: string;
  name: string;
  source: "gltf" | "dom_context" | "naming" | "mixed";
  confidence: ClassificationConfidence;
  completeness: "complete" | "partial" | "incomplete";
  /** True only when evidence and map set are sufficient to render a non-misleading PBR preview. */
  previewEligible: boolean;
  maps: MaterialGroupMap[];
  variants?: MaterialResolutionVariant[];
  previewAssetIds?: number[];
  modelAssetId?: number;
  evidence: string[];
}
