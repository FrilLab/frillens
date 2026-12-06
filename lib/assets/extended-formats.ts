import type {
  AssetClassification,
  AssetFormat,
  ExtendedAssetFormat,
} from "../../types/asset";

interface FormatDefinition {
  format: ExtendedAssetFormat;
  category: "image" | "video" | "audio";
  mime: string;
  extensions: readonly string[];
  signatures: readonly string[];
}

// Detection and consented original download, not native decoder support.
const definitions: readonly FormatDefinition[] = [
  {
    format: "heic",
    category: "image",
    mime: "image/heic",
    extensions: ["heic"],
    signatures: ["heic", "heif"],
  },
  {
    format: "heif",
    category: "image",
    mime: "image/heif",
    extensions: ["heif"],
    signatures: ["heic", "heif"],
  },
  {
    format: "tiff",
    category: "image",
    mime: "image/tiff",
    extensions: ["tiff", "tif"],
    signatures: ["tif", "tiff"],
  },
  {
    format: "jxl",
    category: "image",
    mime: "image/jxl",
    extensions: ["jxl"],
    signatures: ["jxl"],
  },
  {
    format: "jp2",
    category: "image",
    mime: "image/jp2",
    extensions: ["jp2", "j2k", "j2c"],
    signatures: ["jp2", "j2c"],
  },
  {
    format: "psd",
    category: "image",
    mime: "image/vnd.adobe.photoshop",
    extensions: ["psd"],
    signatures: ["psd"],
  },
  {
    format: "dng",
    category: "image",
    mime: "image/x-adobe-dng",
    extensions: ["dng"],
    signatures: ["dng", "tif"],
  },
  {
    format: "cr2",
    category: "image",
    mime: "image/x-canon-cr2",
    extensions: ["cr2"],
    signatures: ["cr2"],
  },
  {
    format: "cr3",
    category: "image",
    mime: "image/x-canon-cr3",
    extensions: ["cr3"],
    signatures: ["cr3"],
  },
  {
    format: "nef",
    category: "image",
    mime: "image/x-nikon-nef",
    extensions: ["nef"],
    signatures: ["nef", "tif"],
  },
  {
    format: "arw",
    category: "image",
    mime: "image/x-sony-arw",
    extensions: ["arw"],
    signatures: ["arw", "tif"],
  },
  {
    format: "ktx",
    category: "image",
    mime: "image/ktx",
    extensions: ["ktx"],
    signatures: ["ktx"],
  },
  {
    format: "dds",
    category: "image",
    mime: "image/vnd.ms-dds",
    extensions: ["dds"],
    signatures: ["dds"],
  },
  {
    format: "exr",
    category: "image",
    mime: "image/x-exr",
    extensions: ["exr"],
    signatures: ["exr"],
  },
  {
    format: "tga",
    category: "image",
    mime: "image/x-tga",
    extensions: ["tga"],
    signatures: ["tga"],
  },
  {
    format: "avi",
    category: "video",
    mime: "video/x-msvideo",
    extensions: ["avi"],
    signatures: ["avi"],
  },
  {
    format: "wmv",
    category: "video",
    mime: "video/x-ms-wmv",
    extensions: ["wmv"],
    signatures: ["asf", "wmv"],
  },
  {
    format: "mkv",
    category: "video",
    mime: "video/x-matroska",
    extensions: ["mkv"],
    signatures: ["mkv"],
  },
  {
    format: "m4v",
    category: "video",
    mime: "video/x-m4v",
    extensions: ["m4v"],
    signatures: ["m4v", "mp4"],
  },
  {
    format: "flv",
    category: "video",
    mime: "video/x-flv",
    extensions: ["flv"],
    signatures: ["flv"],
  },
  {
    format: "mpeg",
    category: "video",
    mime: "video/mpeg",
    extensions: ["mpeg", "mpg"],
    signatures: ["mpg", "mpeg"],
  },
  {
    format: "3gp",
    category: "video",
    mime: "video/3gpp",
    extensions: ["3gp"],
    signatures: ["3gp"],
  },
  {
    format: "ogv",
    category: "video",
    mime: "video/ogg",
    extensions: ["ogv"],
    signatures: ["ogv", "ogx"],
  },
  {
    format: "mts",
    category: "video",
    mime: "video/mp2t",
    extensions: ["mts", "m2ts", "ts"],
    signatures: ["mts", "m2ts", "ts"],
  },
  {
    format: "mxf",
    category: "video",
    mime: "application/mxf",
    extensions: ["mxf"],
    signatures: ["mxf"],
  },
  {
    format: "aac",
    category: "audio",
    mime: "audio/aac",
    extensions: ["aac"],
    signatures: ["aac"],
  },
  {
    format: "wma",
    category: "audio",
    mime: "audio/x-ms-wma",
    extensions: ["wma"],
    signatures: ["asf", "wma"],
  },
  {
    format: "aiff",
    category: "audio",
    mime: "audio/aiff",
    extensions: ["aiff", "aif", "aifc"],
    signatures: ["aif", "aiff"],
  },
  {
    format: "amr",
    category: "audio",
    mime: "audio/amr",
    extensions: ["amr"],
    signatures: ["amr"],
  },
  {
    format: "caf",
    category: "audio",
    mime: "audio/x-caf",
    extensions: ["caf"],
    signatures: ["caf"],
  },
  {
    format: "ac3",
    category: "audio",
    mime: "audio/ac3",
    extensions: ["ac3"],
    signatures: ["ac3"],
  },
  {
    format: "mid",
    category: "audio",
    mime: "audio/midi",
    extensions: ["mid", "midi"],
    signatures: ["mid", "midi"],
  },
  {
    format: "ape",
    category: "audio",
    mime: "audio/x-ape",
    extensions: ["ape"],
    signatures: ["ape"],
  },
  {
    format: "wv",
    category: "audio",
    mime: "audio/wavpack",
    extensions: ["wv"],
    signatures: ["wv"],
  },
  {
    format: "dsf",
    category: "audio",
    mime: "audio/x-dsf",
    extensions: ["dsf"],
    signatures: ["dsf"],
  },
  {
    format: "dff",
    category: "audio",
    mime: "audio/x-dff",
    extensions: ["dff"],
    signatures: ["dff"],
  },
  {
    format: "m4b",
    category: "audio",
    mime: "audio/x-m4b",
    extensions: ["m4b"],
    signatures: ["m4b", "m4a", "mp4"],
  },
];

export function extendedFormat(
  format: AssetFormat,
): FormatDefinition | undefined {
  return definitions.find((item) => item.format === format);
}

export function classifyExtendedMime(mime: string): AssetClassification | null {
  const normalized = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const aliases: Record<string, string> = {
    "video/avi": "video/x-msvideo",
    "video/msvideo": "video/x-msvideo",
    "video/matroska": "video/x-matroska",
    "audio/x-aiff": "audio/aiff",
    "audio/x-wavpack": "audio/wavpack",
    "audio/x-midi": "audio/midi",
    "audio/x-aac": "audio/aac",
    "image/x-tiff": "image/tiff",
    "image/x-photoshop": "image/vnd.adobe.photoshop",
  };
  const canonical = Object.hasOwn(aliases, normalized)
    ? aliases[normalized]
    : normalized;
  const found = definitions.find((item) => item.mime === canonical);
  return found ? { format: found.format, category: found.category } : null;
}

export function classifyExtendedExtension(
  extension: string,
): AssetClassification | null {
  const normalized = extension.toLowerCase();
  const found = definitions.find((item) =>
    item.extensions.includes(normalized),
  );
  return found ? { format: found.format, category: found.category } : null;
}
