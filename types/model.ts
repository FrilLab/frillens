export interface TextureReference {
  index: number;
  kind: "embedded" | "external" | "unknown";
  name: string;
  matchedAsset: string | null;
}

export interface ModelDetails {
  scenes: number;
  nodes: number;
  meshes: number;
  materials: number;
  textures: number;
  images: number;
  animations: number;
  references: TextureReference[];
}
