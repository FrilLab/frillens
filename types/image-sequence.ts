import type { Asset, ImageFormat } from "./asset";

export type SequenceFormat = Extract<ImageFormat, "png" | "jpeg" | "webp">;

export interface SequenceSource {
  asset: Asset;
  url: string;
  width: number;
  height: number;
  format: SequenceFormat;
}

export interface ImageSequence {
  id: string;
  name: string;
  width: number;
  height: number;
  format: SequenceFormat;
  frames: { assetId: number; revision?: number; index: number }[];
  kind: "sequence" | "rotation-candidate" | "rotation";
  completeness: "complete" | "partial" | "unknown";
}
