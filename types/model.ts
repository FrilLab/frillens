export type ModelValidationCoverage =
  | "structural"
  | "incomplete_dependencies"
  | "unsupported_extension"
  | "metadata_only";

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

export interface ModelDetails {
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
  checksPerformed: string[];
  dependencies: ModelDependency[];
  embeddedTextures: ExtractedEmbeddedTexture[];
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
  warnings?: string[];
}
