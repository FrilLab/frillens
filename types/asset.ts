import type { SvgDiagnostic, SvgStatus } from "../lib/assets/svg/types";
import type { FontDetails } from "./font";
import type {
  ModelTextureUsage,
  ModelValidationCoverage,
  TextureValidationStatus,
} from "./model";

export type ImageFormat =
  | "png"
  | "jpeg"
  | "webp"
  | "avif"
  | "gif"
  | "svg"
  | "bmp"
  | "ico";

export type FontFormat = "ttf" | "otf" | "woff" | "woff2";

export type TextureFormat = "ktx2" | "hdr";

export type ModelFormat = "glb" | "gltf";

export type AudioFormat = "mp3" | "wav" | "m4a" | "ogg" | "flac";
export type MediaFormat = "mp4" | "webm" | "mov" | AudioFormat;
export type MediaStatus = "protected" | "stream_manifest" | "stream_or_blob";
export type ExtendedAssetFormat =
  | "heic"
  | "heif"
  | "tiff"
  | "jxl"
  | "jp2"
  | "psd"
  | "dng"
  | "cr2"
  | "cr3"
  | "nef"
  | "arw"
  | "avi"
  | "wmv"
  | "mkv"
  | "m4v"
  | "flv"
  | "mpeg"
  | "3gp"
  | "ogv"
  | "mts"
  | "mxf"
  | "aac"
  | "wma"
  | "aiff"
  | "amr"
  | "caf"
  | "ac3"
  | "mid"
  | "ape"
  | "wv"
  | "dsf"
  | "dff"
  | "m4b";

export type AssetFormat =
  | ExtendedAssetFormat
  | ImageFormat
  | TextureFormat
  | FontFormat
  | ModelFormat
  | MediaFormat
  | "hls"
  | "dash"
  | "unknown";

export type AssetCategory =
  | "image"
  | "animation"
  | "vector"
  | "model"
  | "font"
  | "video"
  | "audio";

export interface AssetClassification {
  format: AssetFormat;
  category: AssetCategory;
}

export type AssetSource =
  | "file"
  | "network"
  | "dom"
  | "background"
  | "inline"
  | "data"
  | "blob";

export interface AcquisitionAttempt {
  strategy:
    | "har"
    | "loaded_resource"
    | "recorded_bridge"
    | "page_cors"
    | "extension_host"
    | "local_blob";
  outcome: "available" | "unavailable" | "rejected";
  permission?: "granted" | "unavailable" | "revoked";
  httpStatus?: number;
  mime?: string;
  bytes?: number;
}

export interface Asset extends AssetClassification {
  id: number;
  name: string;
  size: number | null;
  /** Advisory decoded body size of an already observed resource. */
  observedSize?: number;
  /** Opted-in page-observed CDN model/texture; permits a capped visible read. */
  observedCdnAdvanced?: true;
  dimensions?: { width: number; height: number };
  textureUsage?: (ModelTextureUsage & {
    modelAssetId: number;
    modelName: string;
  })[];
  embeddedTexture?: { modelAssetId: number; imageIndex: number };
  /** Compact evidence from an actual advanced inspection, not the URL. */
  advancedMetadata?:
    | {
        kind: "model";
        triangles: number | null;
        meshes: number;
        coverage: ModelValidationCoverage;
      }
    | {
        kind: "texture";
        width: number;
        height: number;
        coverage: TextureValidationStatus;
      };
  /** Automatic preview outcome is independent of original-file validation. */
  advancedThumbnailStatus?:
    | "checking"
    | "limit"
    | "unavailable"
    | "rendering_failed";
  animated?: boolean;
  mediaStatus?: MediaStatus;
  duration?: number;
  poster?: string;
  readable?: boolean;
  svgOriginal?: string;
  svgReconstructed?: string;
  svgAnimationReconstructed?: boolean;
  status?: SvgStatus;
  diagnostic?: SvgDiagnostic;
  acquisition?: AcquisitionAttempt[];
  formatConfidence?: "inferred" | "confirmed";
  revision?: number;
  /** Metadata from a validated font body, never from its filename. */
  fontFace?: Pick<
    FontDetails,
    "family" | "style" | "weight" | "sampleCoverage"
  > & {
    origin: string;
  };
  sources: AssetSource[];
}
