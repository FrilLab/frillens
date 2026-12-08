import type {
  Asset,
  AssetCategory,
  AssetFormat,
  MediaFormat,
} from "../../types/asset";
import { classifyExtendedExtension, extendedFormat } from "./extended-formats";

export function isMediaFile(format: AssetFormat): format is MediaFormat {
  return (
    format === "mp4" ||
    format === "webm" ||
    format === "mov" ||
    format === "mp3" ||
    format === "wav" ||
    format === "m4a" ||
    format === "ogg" ||
    format === "flac"
  );
}

export function isMediaCategory(category: AssetCategory): boolean {
  return category === "video" || category === "audio";
}

/** Recognize retired formats even when advisory category metadata is incorrect. */
export function isMediaFormat(format: AssetFormat): boolean {
  const definition = extendedFormat(format);
  return (
    isMediaFile(format) ||
    format === "hls" ||
    format === "dash" ||
    (definition !== undefined && definition.category !== "image")
  );
}

export function isMediaAsset(
  asset: Pick<Asset, "category" | "format">,
): boolean {
  return isMediaCategory(asset.category) || isMediaFormat(asset.format);
}

export const MEDIA_MIME: Record<MediaFormat, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

/** Classification only: never acquire, decode or play these resources. */
export function isMediaUrl(url: URL): boolean {
  const filename = url.pathname.split("/").pop() ?? "";
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (!extension) return false;
  const classification = classifyExtendedExtension(extension);
  return (
    isMediaFormat(extension as AssetFormat) ||
    Boolean(classification && isMediaAsset(classification)) ||
    ["opus", "m3u8", "mpd"].includes(extension)
  );
}
