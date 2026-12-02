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
    case "image/bmp":
    case "image/x-ms-bmp":
      return { format: "bmp", category: "image" };
    case "image/vnd.microsoft.icon":
    case "image/x-icon":
      return { format: "ico", category: "image" };
    case "image/svg+xml":
      return { format: "svg", category: "vector" };
    case "image/ktx2":
      return { format: "ktx2", category: "image" };
    case "image/vnd.radiance":
      return { format: "hdr", category: "image" };
    case "video/mp4":
      return { format: "mp4", category: "video" };
    case "video/webm":
      return { format: "webm", category: "video" };
    case "video/quicktime":
      return { format: "mov", category: "video" };
    case "application/vnd.apple.mpegurl":
    case "application/x-mpegurl":
    case "audio/mpegurl":
      return { format: "hls", category: "video" };
    case "application/dash+xml":
      return { format: "dash", category: "video" };
    case "model/gltf-binary":
      return { format: "glb", category: "model" };
    case "model/gltf+json":
      return { format: "gltf", category: "model" };
    default:
      return null;
  }
}
