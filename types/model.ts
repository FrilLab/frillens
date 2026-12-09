export type ModelValidationCoverage =
  | "structural"
  | "incomplete_dependencies"
  | "unsupported_extension"
  | "metadata_only"
  | "prefix_only";

export type DependencyStatus =
  | "validated"
  | "present"
  | "missing"
  | "ambiguous"
  | "unsupported"
  | "invalid_uri";

export interface ModelDependency {
  id: string;
  role: "buffer" | "image";
  index: number;
  sourceKind: "glb_bin" | "buffer_view" | "data_uri" | "external";
  uri: string | null;
  safeRelativePath: string | null;
  mimeType: string | null;
  byteLength: number | null;
  matchedAsset: string | null;
  status: DependencyStatus;
  extensions?: string[];
}

export interface ExtractedEmbeddedTexture {
  index: number;
  name: string;
  mimeType: string;
  byteLength: number;
  width?: number;
  height?: number;
}

/** Declared material usage, not a filename heuristic. */
export interface ModelTextureUsage {
  imageIndex: number;
  materialIndex: number;
  materialName: string;
  role: string;
  expectedColorSpace: "srgb" | "linear";
}

export interface TextureReference {
  index: number;
  kind: "embedded" | "external" | "unknown";
  name: string;
  matchedAsset: string | null;
}

export interface BufferReference {
  index: number;
  byteLength: number;
  kind: "embedded" | "external";
  name: string;
}

export interface GeometrySummary {
  primitives: number;
  vertices: number | null;
  triangles: number | null;
  modes: number[];
  indexTypes: string[];
  sparse: boolean;
  bounds: { min: number[]; max: number[] } | null;
}

export interface ModelDetails {
  geometry: GeometrySummary;
  skins: number;
  joints: number;
  declaredBufferBytes: number;
  bufferCount: number;
  version: string;
  generator: string | null;
  scenes: number;
  nodes: number;
  meshes: number;
  materials: number;
  textures: number;
  images: number;
  animations: number;
  bufferViews: number;
  accessors: number;
  accessorTypes: string[];
  buffers: BufferReference[];
  extensionsUsed: string[];
  extensionsRequired: string[];
  notes: string[];
  references: TextureReference[];
  validationCoverage: ModelValidationCoverage;
  geometryPayload?: "checked" | "partial" | "invalid";
  checksPerformed: string[];
  dependencies: ModelDependency[];
  embeddedTextures: ExtractedEmbeddedTexture[];
  textureUsages?: ModelTextureUsage[];
  packageReady: boolean;
}

export type TextureValidationStatus =
  | "validated_payload"
  | "header_only"
  | "truncated"
  | "unsupported_compression";

export interface TextureMetadata {
  format: "ktx2" | "hdr";
  width: number;
  height: number;
  depth: number;
  levels: number;
  layers: number;
  faces: number;
  encoding: string;
  validationStatus: TextureValidationStatus;
  orientation?: string;
  gpuBytes?: number;
  decodedBytes?: number;
  colorSpace?: "srgb" | "linear";
  warnings?: string[];
}
