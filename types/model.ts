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
}

export interface TextureMetadata {
  format: "ktx2" | "hdr";
  width: number;
  height: number;
  depth: number;
  levels: number;
  layers: number;
  faces: number;
  encoding: string;
}
