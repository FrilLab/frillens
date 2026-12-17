import type {
  SvgDependencyStatus,
  SvgDiagnostic,
  SvgStatus,
} from "../lib/assets/svg/types";
import type { FontDetails } from "./font";
import type {
  ModelTextureUsage,
  ModelValidationCoverage,
  TextureValidationStatus,
} from "./model";
import type { SemanticClassification } from "./semantic";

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
export type MediaStatus =
  | "protected"
  | "stream_manifest"
  | "stream_or_blob"
  | "unresolved_stream";
export type SemanticTextureRole =
  | "environment"
  | "base_color"
  | "normal"
  | "roughness"
  | "metalness"
  | "ambient_occlusion"
  | "displacement"
  | "emissive"
  | "packed";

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
  | "ktx"
  | "dds"
  | "exr"
  | "tga"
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

export type AcquisitionState =
  | "available"
  | "permission_required"
  | "permission_denied"
  | "permission_revoked"
  | "unavailable"
  | "restricted";

export type HostAccessStatus =
  | "permission_required"
  | "requesting"
  | "granted"
  | "retrying"
  | "denied"
  | "revoked"
  | "unavailable";

export interface HostAccessGroup {
  /** Exact scheme + hostname match pattern, e.g. `https://i.namu.wiki/*`. */
  pattern: string;
  /** Exact scheme + hostname origin without path or query, e.g. `https://i.namu.wiki`. */
  origin: string;
  /** Safe readable hostname label without paths, query parameters, or credentials. */
  displayHost: string;
  /** Canonical current-document asset IDs associated with this host. */
  assetIds: number[];
  /** Number of assets currently awaiting host access or verification after grant. */
  awaitingCount: number;
  /** Number of assets already verified from this host. */
  verifiedCount: number;
  /** Number of assets currently verifying from this host. */
  verifyingCount: number;
  /** Number of already-authorized or retryable temporarily unavailable assets. */
  unavailableCount: number;
  /** True when all counted assets in this group are image/animation/vector assets. */
  imagesOnly: boolean;
  /** Current host-level permission and retry status. */
  status: HostAccessStatus;
  /** Whether Chrome currently holds an optional host grant for `pattern`. */
  permissionGranted: boolean;
}

export interface AssetSummaryCounts {
  detected: number;
  verified: number;
  verifying: number;
  awaitingAccess: number;
  unavailable: number;
  restricted: number;
  unsafe: number;
  pending: number;
}

export type ValidationStage =
  | "not_checked"
  | "checking"
  | "header_inspected"
  | "container_validated"
  | "payload_validated"
  | "invalid"
  | "unsupported"
  | "source_unavailable"
  | "budget_exceeded"
  | "cancelled";

export type PreviewUnavailableReason =
  | "unsupported_extension"
  | "missing_dependency"
  | "unreadable_source"
  | "invalid_content"
  | "unsupported_decoder"
  | "budget_exceeded"
  | "cancelled";

export interface PreviewState {
  status:
    | "ready"
    | "reduced"
    | "checking"
    | "unavailable"
    | "budget_exceeded"
    | "cancelled";
  reason?: PreviewUnavailableReason;
  previewDimensions?: { width: number; height: number };
}

export type OriginalDownloadState =
  | "verified"
  | "unverified_allowed"
  | "unavailable"
  | "restricted";

/** Page-declared responsive/lazy image; descriptors are not decoded dimensions. */
export interface DeclaredImageCandidate {
  width?: number;
  density?: number;
}

export type ModelPreviewFailure =
  | "geometry_budget"
  | "geometry_unavailable"
  | "render_budget"
  | "render_dependencies"
  | "render_extensions"
  | "render_structure"
  | "renderer_unavailable"
  | "render_failed";

export interface Asset extends AssetClassification {
  id: number;
  name: string;
  size: number | null;
  /** Advisory decoded body size of an already observed resource. */
  observedSize?: number;
  /** Opted-in page-observed CDN model/texture; permits a capped visible read. */
  observedCdnAdvanced?: true;
  dimensions?: { width: number; height: number };
  /** Page-declared candidate, not yet verified or observed as loaded. */
  declaredImage?: DeclaredImageCandidate;
  textureUsage?: (ModelTextureUsage & {
    modelAssetId: number;
    modelName: string;
  })[];
  /** Semantic texture role derived from format, glTF material, or page context. */
  textureRole?: SemanticTextureRole;
  embeddedTexture?: { modelAssetId: number; imageIndex: number };
  /** Compact evidence from an actual advanced inspection, not the URL. */
  advancedMetadata?:
    | {
        kind: "model";
        triangles: number | null;
        meshes: number;
        coverage: ModelValidationCoverage;
        previewAdmitted?: true;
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
  modelPreviewFailure?: ModelPreviewFailure;
  /** Orthogonal acquisition availability independent of payload verification trust. */
  acquisitionState?: AcquisitionState;
  /** Orthogonal validation stage independent of preview and download state. */
  validationStage?: ValidationStage;
  /** Orthogonal preview availability and quality state. */
  previewState?: PreviewState;
  /** Orthogonal original download policy state. */
  originalDownloadState?: OriginalDownloadState;
  animated?: boolean;
  mediaStatus?: MediaStatus;
  /** Direct DOM playback hint for URL-less srcObject / MediaStream diagnostics. */
  mediaPlaybackHint?: "media_stream" | "src_object";
  /** Advisory non-zero HTTP status observed from Resource Timing for this DOM media. */
  observedHttpStatus?: number;
  /** Advisory MIME observed during discovery (never validation proof). */
  observedMime?: string;
  duration?: number;
  poster?: string;
  readable?: boolean;
  svgOriginal?: string;
  svgReconstructed?: string;
  svgAnimationReconstructed?: boolean;
  /** External SVG sprite dependency state, orthogonal from original safety. */
  svgDependencyStatus?: SvgDependencyStatus;
  /** Original externally dependent SVG is never marked independently safe. */
  svgOriginalSafe?: false;
  /** Canonical observed sprite source asset IDs referenced by this SVG consumer. */
  svgSpriteSourceIds?: number[];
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
  /** Semantic role and texture map classification, independent of file format and base category. */
  semantic?: SemanticClassification;
  sources: AssetSource[];
}
