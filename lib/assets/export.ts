import type { Asset } from "../../types/asset";
import { imageFormat } from "./local";
import { inspectModel, modelFormat } from "./model";
import { inspectTexture, textureFormat } from "./texture";

export function exportName(asset: Asset, blob: Blob): string {
  const format =
    imageFormat(blob.type) ??
    textureFormat(blob.type) ??
    modelFormat(blob.type);
  if (!format || asset.format === format) return asset.name;
  const stem = asset.name.replace(
    /\.(?:png|jpe?g|webp|avif|gif|svg|ktx2|hdr|glb|gltf|unknown)$/i,
    "",
  );
  return `${stem}.${format === "jpeg" ? "jpg" : format}`;
}

export async function assertExportable(blob: Blob): Promise<void> {
  const model = modelFormat(blob.type);
  if (model) {
    inspectModel(new Uint8Array(await blob.arrayBuffer()), model);
    return;
  }
  const texture = textureFormat(blob.type);
  if (texture) {
    inspectTexture(new Uint8Array(await blob.arrayBuffer()), texture);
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
