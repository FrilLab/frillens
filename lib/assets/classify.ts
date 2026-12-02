import type { AssetClassification } from "../../types/asset";

export function classifyAssetMimeType(
  contentType: string,
): AssetClassification | null {
  const mimeType = contentType.split(";", 1)[0]?.trim().toLowerCase();

  switch (mimeType) {
    case "image/png":
    case "image/x-png":
      return { format: "png", category: "image" };
    case "image/apng":
      return { format: "png", category: "animation" };
    case "image/jpeg":
    case "image/pjpeg":
      return { format: "jpeg", category: "image" };
    case "image/webp":
      return { format: "webp", category: "image" };
    case "image/avif":
      return { format: "avif", category: "image" };
    case "image/gif":
      return { format: "gif", category: "animation" };
    case "image/svg+xml":
      return { format: "svg", category: "vector" };
    case "image/ktx2":
      return { format: "ktx2", category: "image" };
    case "image/vnd.radiance":
      return { format: "hdr", category: "image" };
    case "model/gltf-binary":
      return { format: "glb", category: "model" };
    case "model/gltf+json":
      return { format: "gltf", category: "model" };
    default:
      return null;
  }
}
