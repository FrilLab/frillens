import type { AssetClassification } from "../../types/asset";
import { classifyExtendedMime } from "./extended-formats";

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
    case "audio/mpeg":
    case "audio/mp3":
      return { format: "mp3", category: "audio" };
    case "audio/wav":
    case "audio/wave":
    case "audio/x-wav":
      return { format: "wav", category: "audio" };
    case "audio/mp4":
    case "audio/x-m4a":
      return { format: "m4a", category: "audio" };
    case "audio/ogg":
    case "audio/opus":
      return { format: "ogg", category: "audio" };
    case "audio/flac":
    case "audio/x-flac":
      return { format: "flac", category: "audio" };
    case "video/mp4":
      return { format: "mp4", category: "video" };
    case "video/webm":
      return { format: "webm", category: "video" };
    case "video/quicktime":
      return { format: "mov", category: "video" };
    case "application/vnd.apple.mpegurl":
    case "application/x-mpegurl":
    case "audio/mpegurl":
    case "audio/x-mpegurl":
      return { format: "hls", category: "video" };
    case "application/dash+xml":
      return { format: "dash", category: "video" };
    case "font/ttf":
    case "application/x-font-ttf":
      return { format: "ttf", category: "font" };
    case "font/otf":
    case "application/x-font-otf":
      return { format: "otf", category: "font" };
    case "font/woff":
    case "application/font-woff":
    case "application/x-font-woff":
      return { format: "woff", category: "font" };
    case "font/woff2":
    case "application/font-woff2":
    case "application/x-font-woff2":
      return { format: "woff2", category: "font" };
    case "model/gltf-binary":
      return { format: "glb", category: "model" };
    case "model/gltf+json":
      return { format: "gltf", category: "model" };
    default:
      return classifyExtendedMime(contentType);
  }
}
