import type {
  ProtectionStatus,
  VideoContainerFormat,
  VideoValidationStatus,
} from "./video";

/**
 * Confidence level distinguishing browser/byte-confirmed facts from
 * advisory metadata and unknown states.
 */
export type EvidenceConfidence = "confirmed" | "advisory" | "unknown";

/**
 * Origin of an observation. Kept bounded and deduplicated on MediaEvidence
 * so element-level, resource-level, frame-level, and document-level facts
 * remain distinguishable.
 */
export type EvidenceProvenance =
  | "element"
  | "resource"
  | "frame"
  | "document"
  | "manifest"
  | "header_prefix"
  | "body_validation"
  | "cooperative_diagnostic";

/**
 * Orthogonal transport dimension.
 * An observed HTTP resource proves an HTTP resource exists, not that all
 * playback bytes travel over HTTP. A MediaStream does not prove WebRTC.
 */
export type TransportKind = "http" | "webrtc" | "hybrid" | "unknown";

/**
 * Orthogonal playback mechanism dimension.
 * Separate from transport, streaming protocol, container, and protection.
 */
export type PlaybackKind =
  | "native"
  | "ordinary_blob"
  | "potential_mse"
  | "confirmed_mse"
  | "media_stream"
  | "unknown";

/**
 * Orthogonal streaming protocol dimension.
 */
export type MediaProtocol = "progressive" | "hls" | "dash" | "unknown";

/**
 * Orthogonal access & inspection progression state.
 * Distinct from protection status and container validation.
 */
export type MediaAccessState =
  | "observed"
  | "unresolved"
  | "partially_inspected"
  | "validated"
  | "protected"
  | "access_denied"
  | "unsupported";

/**
 * User-facing diagnostic state derived from orthogonal MediaEvidence dimensions.
 * Used for minimal, honest UI status presentation without exposing raw heuristics.
 */
export type UserFacingMediaDiagnosticState =
  | "source_available"
  | "manifest_detected"
  | "manifest_inspection_incomplete"
  | "selected_quality_unavailable"
  | "source_expired"
  | "unsupported_manifest"
  | "streaming_unresolved"
  | "frame_not_inspected"
  | "permission_required"
  | "protected_media"
  | "access_denied"
  | "unsupported_source";

/**
 * Browser-scoped observation identity binding evidence to an exact tab,
 * frame, document, origin, and observer generation.
 *
 * Identity alone never grants acquisition authority.
 */
export interface MediaObservationIdentity {
  tabId: number;
  windowId?: number | undefined;
  frameId: number;
  documentId?: string | undefined;
  origin?: string | undefined;
  generation?: string | undefined;
  /** Stable key within the frame/document scope (normalized URL or element:<id>). */
  sourceKey: string;
  /** Document-scoped internal element identity for srcObject / DOM players. */
  elementId?: string | undefined;
}

/**
 * Cooperative transport counters reported by an owned test player or
 * explicitly authorized diagnostic interface. Never collected by hooking
 * RTCPeerConnection, DataChannels, ICE candidates, or SDP.
 */
export interface CooperativeTransportStats {
  /** Explicit provenance identifying the cooperative diagnostic source. */
  source: string;
  httpBytes: number;
  peerBytes: number;
  verified?: boolean | undefined;
}

export interface ClassifiedDimension<T extends string> {
  kind: T;
  confidence: EvidenceConfidence;
}

export interface MediaProtectionEvidence {
  status: ProtectionStatus;
  reason?: string | undefined;
  confidence: EvidenceConfidence;
}

export interface MediaEvidenceMetadata {
  duration?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  observedBytes?: number | undefined;
  mimeType?: string | undefined;
  isLive?: boolean | undefined;
  httpStatus?: number | undefined;
}

/**
 * Unified, orthogonal media intelligence contract connecting observation,
 * playback & transport awareness, source resolution, and Video Core.
 *
 * Security invariants:
 * - Advisory metadata can never override protection or access-denial evidence.
 * - Awareness never grants acquisition or download authority.
 * - Partial prefix inspection never sets validation to "validated".
 */
export interface MediaEvidence {
  identity: MediaObservationIdentity;
  provenance: EvidenceProvenance[];
  playback: ClassifiedDimension<PlaybackKind>;
  transport: ClassifiedDimension<TransportKind>;
  protocol: ClassifiedDimension<MediaProtocol>;
  container: ClassifiedDimension<VideoContainerFormat>;
  protection: MediaProtectionEvidence;
  access: MediaAccessState;
  validation: VideoValidationStatus;
  metadata: MediaEvidenceMetadata;
  observedAt: number;
  updatedAt: number;
}
