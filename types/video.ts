import type { MediaEvidence } from "./media-evidence";

export type VideoProtocol =
  | "progressive"
  | "hls"
  | "dash"
  | "blob"
  | "mse"
  | "unknown";

export type ResolvedMediaKind =
  | "progressive"
  | "hls_manifest"
  | "dash_manifest"
  | "ordinary_blob"
  | "mse_stream"
  | "unresolved_stream"
  | "protected";

export type VideoContainerFormat =
  | "mp4"
  | "fmp4"
  | "webm"
  | "mov"
  | "mkv"
  | "avi"
  | "m4v"
  | "mpeg"
  | "ts"
  | "m2ts"
  | "ogv"
  | "3gp"
  | "mp3"
  | "aac"
  | "m4a"
  | "wav"
  | "flac"
  | "ogg"
  | "opus"
  | "webm_audio"
  | "hls"
  | "dash"
  | "cmaf"
  | "unknown";

export type ProtectionStatus =
  | "none"
  | "encrypted_hls"
  | "dash_content_protection"
  | "eme_protected"
  | "platform_restricted"
  | "unknown";

export type VideoValidationStatus =
  | "unknown"
  | "inspecting"
  | "validated"
  | "partially_validated"
  | "invalid"
  | "unsupported"
  | "blocked"
  | "failed";

export type ThumbnailStatus =
  | "idle"
  | "loading"
  | "poster"
  | "associated"
  | "extracted"
  | "fallback"
  | "failed";

export interface MediaCapabilities {
  canDiscover: boolean;
  canInspectMetadata: boolean;
  canPreview: boolean;
  canDirectDownload: boolean;
  canStreamDownload: boolean;
  canMux: boolean;
  canExtractAudio: boolean;
  canExtractFrames: boolean;
  canRecordLive: boolean;
  canTranscode: boolean;
}

export interface VideoVariant {
  id: string;
  label: string;
  url: string;
  container: VideoContainerFormat;
  mimeType?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  frameRate?: number | undefined;
  bandwidth?: number | undefined;
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
  audioGroupId?: string | undefined;
  subtitleGroupId?: string | undefined;
  estimatedBytes?: number | undefined;
  isVideoOnly?: boolean | undefined;
  isAudioOnly?: boolean | undefined;
  representationId?: string | undefined;
  adaptationSetId?: string | undefined;
  periodId?: string | undefined;
  initSegmentUrl?: string | undefined;
  initSegmentByteRange?: ByteRange | undefined;
}

export interface AudioTrack {
  id: string;
  label: string;
  language?: string | undefined;
  url?: string | undefined;
  groupId?: string | undefined;
  codec?: string | undefined;
  channels?: number | undefined;
  sampleRate?: number | undefined;
  bitrate?: number | undefined;
  mimeType?: string | undefined;
  isDefault?: boolean | undefined;
  isAutoSelect?: boolean | undefined;
  representationId?: string | undefined;
  initSegmentUrl?: string | undefined;
  initSegmentByteRange?: ByteRange | undefined;
}

export interface SubtitleTrack {
  id: string;
  label: string;
  language?: string | undefined;
  url: string;
  format: "vtt" | "srt" | "ttml" | "unknown";
  groupId?: string | undefined;
  isDefault?: boolean | undefined;
}

export interface ByteRange {
  start: number;
  end: number;
}

export interface MediaSegmentRef {
  index: number;
  url: string;
  duration: number;
  sequenceNumber: number;
  byteRange?: ByteRange | undefined;
  initSegmentUrl?: string | undefined;
  initSegmentByteRange?: ByteRange | undefined;
  discontinuity?: boolean | undefined;
  startTime?: number | undefined;
  endTime?: number | undefined;
  title?: string | undefined;
  isEncrypted?: boolean | undefined;
}

export interface VideoMetadata {
  extension?: string | undefined;
  container?: VideoContainerFormat | undefined;
  mimeType?: string | undefined;
  fileSize?: number | undefined;
  estimatedOutputSize?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  duration?: number | undefined;
  frameRate?: number | undefined;
  videoBitrate?: number | undefined;
  audioBitrate?: number | undefined;
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
  aspectRatio?: string | undefined;
  audioChannels?: number | undefined;
  sampleRate?: number | undefined;
  audioLanguages?: string[] | undefined;
  hdr?: boolean | undefined;
  rotation?: number | undefined;
  trackCount?: number | undefined;
  isLive?: boolean | undefined;
  validationScope?:
    | "none"
    | "manifest"
    | "partial"
    | "container"
    | "complete"
    | undefined;
}

export type VideoOutputMode = "original" | "video_only" | "audio_only";

export type InitSegmentInspectionState =
  | "not_required"
  | "required_missing"
  | "declared_unvalidated"
  | "structurally_validated"
  | "invalid";

export interface ManifestInspectionState {
  masterParsed: boolean;
  mediaPlaylistParsed: boolean;
  selectedVariantInspected: boolean;
  audioRenditionInspected: boolean;
  /** True when the selected stream/container requires an initialization segment before muxing. */
  initSegmentRequired: boolean;
  /** True when required initialization segment URI(s) are declared in the manifest. */
  initSegmentDeclared: boolean;
  /** True ONLY after actual binary initialization segment bytes have been structurally validated. */
  initSegmentValidated: boolean;
  /** Orthogonal initialization segment inspection status. */
  initSegmentState: InitSegmentInspectionState;
  processingSupported: boolean;
  selectedVariantId?: string | undefined;
  selectedAudioTrackId?: string | undefined;
  selectedOutputMode?: VideoOutputMode | undefined;
  advisorySegmentFormat?: "ts" | "fmp4" | "unknown" | undefined;
  childFailureCode?: VideoErrorCode | undefined;
  childFailureMessageKey?: string | undefined;
  childFailureDetail?: string | undefined;
  childFailureRecoverable?: boolean | undefined;
  unsupportedReason?: string | undefined;
  harmlessUnknownTags?: string[] | undefined;
  protectionDependentTags?: string[] | undefined;
}

export interface VideoAsset {
  id: string;
  tabId: number;
  frameId?: number | undefined;
  origin?: string | undefined;
  pageUrl?: string | undefined;
  title?: string | undefined;
  filename: string;
  sourceUrl?: string | undefined;
  manifestUrl?: string | undefined;
  posterUrl?: string | undefined;
  storyboardUrl?: string | undefined;
  protocol: VideoProtocol;
  container: VideoContainerFormat;
  duration?: number | undefined;
  isLive?: boolean | undefined;
  fileSize?: number | undefined;
  estimatedSize?: number | undefined;
  dimensions?: { width: number; height: number } | undefined;
  variants: VideoVariant[];
  audioTracks: AudioTrack[];
  subtitleTracks: SubtitleTrack[];
  metadata: VideoMetadata;
  protectionStatus: ProtectionStatus;
  protectionReason?: string | undefined;
  validationStatus: VideoValidationStatus;
  thumbnailStatus: ThumbnailStatus;
  capabilities: MediaCapabilities;
  /** Orthogonal media intelligence evidence (transport, playback, provenance, confidence). */
  evidence?: MediaEvidence | undefined;
  /** Structured manifest & child-playlist inspection progress (distinct from complete-media verification). */
  manifestInspection?: ManifestInspectionState | undefined;
  /** References to underlying FrilLens Asset IDs when linked. */
  linkedAssetIds: number[];
  /** Observed segment count (grouped, never exposed as separate cards). */
  observedSegmentCount: number;
  discoveredAt: number;
  updatedAt: number;
}

export type VideoErrorCode =
  | "NETWORK_ERROR"
  | "REQUEST_TIMEOUT"
  | "PERMISSION_DENIED"
  | "SOURCE_EXPIRED"
  | "INVALID_MANIFEST"
  | "UNSUPPORTED_MANIFEST"
  | "MANIFEST_INSPECTION_INCOMPLETE"
  | "QUALITY_UNAVAILABLE"
  | "INVALID_MEDIA"
  | "UNSUPPORTED_CONTAINER"
  | "UNSUPPORTED_CODEC"
  | "PROTECTED_MEDIA"
  | "BUDGET_EXCEEDED"
  | "STORAGE_QUOTA_EXCEEDED"
  | "SEGMENT_MISSING"
  | "MUXING_FAILED"
  | "TIMESTAMP_DISCONTINUITY"
  | "OUTPUT_VALIDATION_FAILED"
  | "PREVIEW_UNSUPPORTED"
  | "DOWNLOAD_INTERRUPTED";

export interface VideoDownloadError {
  code: VideoErrorCode;
  messageKey: string;
  detail?: string | undefined;
  recoverable: boolean;
}

export type DownloadJobStatus =
  | "queued"
  | "preparing"
  | "downloading"
  | "paused"
  | "processing"
  | "muxing"
  | "finalizing"
  | "saving"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "failed";

export type OutputContainerChoice = "original" | "mp4" | "webm" | "audio";

export interface DownloadJobOptions {
  variantId?: string | undefined;
  audioTrackId?: string | undefined;
  audioOnly?: boolean | undefined;
  videoOnly?: boolean | undefined;
  outputFormat?: OutputContainerChoice | undefined;
  filename?: string | undefined;
}

export interface DownloadJob {
  id: string;
  assetId: string;
  tabId: number;
  status: DownloadJobStatus;
  protocol: VideoProtocol;
  filename: string;
  outputFormat: OutputContainerChoice;
  variantLabel?: string | undefined;
  audioTrackLabel?: string | undefined;
  downloadedBytes: number;
  totalBytes?: number | undefined;
  completedSegments?: number | undefined;
  totalSegments?: number | undefined;
  transferRate?: number | undefined;
  estimatedRemainingTime?: number | undefined;
  canPause: boolean;
  canResume: boolean;
  cancellable?: boolean | undefined;
  browserDownloadId?: number | undefined;
  createdAt: number;
  updatedAt: number;
  error?: VideoDownloadError | undefined;
}

export type LiveRecordingStatus =
  | "ready"
  | "recording"
  | "stopping"
  | "finalizing"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "failed";

export interface LiveRecordingState {
  id: string;
  assetId: string;
  status: LiveRecordingStatus;
  cancellable?: boolean | undefined;
  recordedDuration: number;
  downloadedBytes: number;
  segmentCount: number;
  droppedSegments: number;
  transferRate: number;
  startedAt?: number | undefined;
  error?: VideoDownloadError | undefined;
}

export type FrameExportFormat = "png" | "jpeg" | "webp";

export interface DerivedVideoFrame {
  sourceVideoId: string;
  timestamp: number;
  width: number;
  height: number;
  format: FrameExportFormat;
  derived: true;
}

export interface StoryboardConfig {
  frameCount: number;
  columns: number;
  tileWidth: number;
  tileHeight: number;
  format: FrameExportFormat;
  quality: number;
  includeTimestamps: boolean;
}

export interface VideoResourceBudget {
  maxConcurrentDownloads: number;
  maxConcurrentSegmentFetches: number;
  maxInMemoryBufferBytes: number;
  maxWorkerCount: number;
  maxPreviewCacheEntries: number;
  maxThumbnailCacheBytes: number;
  maxManifestBytes: number;
  maxManifestSegments: number;
  maxXmlDepth: number;
  maxLiveRecordingSeconds: number;
}
