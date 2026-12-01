import type { Asset } from "../../types/asset";
import { imageFormat } from "./local";
import { inspectModel, modelFormat } from "./model";

export function exportName(asset: Asset, blob: Blob): string {
  const format = imageFormat(blob.type);
  if (asset.format !== "unknown" || !format) return asset.name;
  return `${asset.name}.${format === "jpeg" ? "jpg" : format}`;
}

export async function assertExportable(blob: Blob): Promise<void> {
  const model = modelFormat(blob.type);
  if (model) {
    inspectModel(new Uint8Array(await blob.arrayBuffer()), model);
    return;
  }
  if (!imageFormat(blob.type)) throw new Error("unsupported");
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    if (
      !image.naturalWidth ||
      !image.naturalHeight ||
      image.naturalWidth * image.naturalHeight > 40_000_000
    ) {
      throw new Error("invalid dimensions");
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function saveBlobUrl(url: string, filename: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
}
