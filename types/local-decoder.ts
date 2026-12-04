export type DracoAttribute = {
  name: string;
  id: number;
  components: number;
  componentType: number;
};

export type DracoPrimitive = {
  points: number;
  indices: number;
  attributes: DracoAttribute[];
};

export type DracoOutput = {
  index: Uint32Array<ArrayBuffer>;
  attributes: {
    name: string;
    components: number;
    values:
      | Float32Array<ArrayBuffer>
      | Uint32Array<ArrayBuffer>
      | Uint16Array<ArrayBuffer>
      | Int16Array<ArrayBuffer>
      | Uint8Array<ArrayBuffer>
      | Int8Array<ArrayBuffer>;
  }[];
};

export type BasisOutput = {
  srgb: boolean;
  mips: { width: number; height: number; pixels: Uint8Array<ArrayBuffer> }[];
};

export type DecoderJob =
  | { kind: "draco"; bytes: ArrayBuffer; primitive: DracoPrimitive }
  | { kind: "basis"; bytes: ArrayBuffer; maxPixels: number; level?: number };

export type DecoderOutput<T extends DecoderJob> = T extends { kind: "draco" }
  ? DracoOutput
  : BasisOutput;
