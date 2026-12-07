import type {
  CooperativeTransportStats,
  EvidenceConfidence,
  EvidenceProvenance,
  MediaEvidence,
  MediaObservationIdentity,
  MediaProtocol,
} from "../../../types/media-evidence";
import type { VideoValidationStatus } from "../../../types/video";
import {
  deriveMediaAccessState,
  isEvidenceProtected,
} from "../awareness/media-state";
import { detectPlaybackMechanism } from "../awareness/playback-detector";
import { detectTransportEvidence } from "../awareness/transport-evidence";
import {
  classifyMediaSourceEvidence,
  type MediaSourceEvidence,
  type MediaSourceResolution,
} from "./source-resolution";

export interface BuildMediaEvidenceInput {
  identity: MediaObservationIdentity;
  source: MediaSourceEvidence;
  resolution?: MediaSourceResolution | undefined;
  provenance?: readonly EvidenceProvenance[] | undefined;
  fromMediaElement?: boolean | undefined;
  isMediaStream?: boolean | undefined;
  localBlobReadable?: boolean | undefined;
  localBlobFetchFailed?: boolean | undefined;
  cooperativeMseConfirmed?: boolean | undefined;
  cooperativeSource?: string | undefined;
  cooperativeStats?: CooperativeTransportStats | undefined;
  httpResponseObserved?: boolean | undefined;
  httpFetchConfirmed?: boolean | undefined;
  httpStatus?: number | undefined;
  hasPermission?: boolean | undefined;
  duration?: number | undefined;
  dimensions?: { width: number; height: number } | undefined;
  observedBytes?: number | undefined;
  isLive?: boolean | undefined;
  validationStatus?: VideoValidationStatus | undefined;
  now?: number | undefined;
}

const MAX_PROVENANCE_ENTRIES = 8;

function toMediaProtocol(
  protocol: MediaSourceResolution["protocol"],
): MediaProtocol {
  if (protocol === "progressive" || protocol === "hls" || protocol === "dash") {
    return protocol;
  }
  return "unknown";
}

function protocolConfidence(
  resolution: MediaSourceResolution,
  protocol: MediaProtocol,
): EvidenceConfidence {
  if (protocol === "unknown") return "unknown";
  if (resolution.validated) return "confirmed";
  if (
    resolution.evidenceStrength === "mime_and_extension" ||
    resolution.evidenceStrength === "mime_only" ||
    resolution.evidenceStrength === "extension_only"
  ) {
    return "advisory";
  }
  return "unknown";
}

function containerConfidence(
  resolution: MediaSourceResolution,
): EvidenceConfidence {
  if (resolution.container === "unknown") return "unknown";
  if (resolution.validated) return "confirmed";
  if (
    resolution.evidenceStrength === "mime_and_extension" ||
    resolution.evidenceStrength === "mime_only" ||
    resolution.evidenceStrength === "extension_only"
  ) {
    return "advisory";
  }
  return "unknown";
}

function inferProvenance(
  input: BuildMediaEvidenceInput,
  resolution: MediaSourceResolution,
): EvidenceProvenance[] {
  const set = new Set<EvidenceProvenance>(input.provenance ?? []);
  if (input.fromMediaElement || input.identity.elementId) {
    set.add("element");
  }
  if (input.httpResponseObserved || input.source.contentType) {
    set.add("resource");
  }
  if (input.identity.frameId > 0) {
    set.add("frame");
  } else {
    set.add("document");
  }
  if (input.source.bodyPrefix && resolution.validated) {
    set.add("manifest");
  }
  if (input.source.headerBytes && input.source.headerBytes.byteLength > 0) {
    set.add("header_prefix");
  }
  if (input.cooperativeStats || input.cooperativeMseConfirmed) {
    set.add("cooperative_diagnostic");
  }
  return [...set].slice(0, MAX_PROVENANCE_ENTRIES);
}

/**
 * Builds a unified, orthogonal `MediaEvidence` record from browser-observable
 * metadata, source resolution, and awareness classifiers.
 *
 * Security invariant:
 * - Never promotes advisory MIME or partial prefix inspection to `validated`.
 * - Absence of EME signals yields protection confidence `unknown`, never proof
 *   that media is unprotected.
 */
export function buildMediaEvidence(
  input: BuildMediaEvidenceInput,
): MediaEvidence {
  const resolution =
    input.resolution ?? classifyMediaSourceEvidence(input.source);
  const now = input.now ?? Date.now();

  const playback = detectPlaybackMechanism({
    url: input.source.url,
    isSrcObject: input.source.isSrcObject,
    isMediaStream: input.isMediaStream,
    isLiveDuration: input.source.isLiveDuration,
    localBlobReadable: input.localBlobReadable,
    localBlobFetchFailed: input.localBlobFetchFailed,
    cooperativeMseConfirmed: input.cooperativeMseConfirmed,
    cooperativeSource: input.cooperativeSource,
    mediaStatus: input.source.mediaStatus,
    fromMediaElement: input.fromMediaElement,
  });

  const transport = detectTransportEvidence({
    url: input.source.url,
    httpResponseObserved: input.httpResponseObserved,
    httpFetchConfirmed: input.httpFetchConfirmed,
    cooperativeStats: input.cooperativeStats,
  });

  const protocolKind = toMediaProtocol(resolution.protocol);
  const protocol = {
    kind: protocolKind,
    confidence: protocolConfidence(resolution, protocolKind),
  };

  const container = {
    kind: resolution.container,
    confidence: containerConfidence(resolution),
  };

  const isProtected = resolution.protection.blocked;
  const protectionConfidence: EvidenceConfidence = isProtected
    ? "confirmed"
    : "unknown";

  // Partial prefix inspection (headerBytes without full-body validation) must
  // never be marked "validated".
  const derivedValidation: VideoValidationStatus =
    input.validationStatus ??
    (isProtected
      ? "blocked"
      : resolution.validated && input.source.headerBytes
        ? "partially_validated"
        : resolution.validated && input.source.bodyPrefix
          ? "partially_validated"
          : "unknown");

  const isUnresolved =
    !isProtected &&
    (resolution.kind === "unresolved_stream" ||
      resolution.kind === "mse_stream" ||
      playback.kind === "confirmed_mse" ||
      playback.kind === "potential_mse" ||
      playback.kind === "media_stream");

  const access = deriveMediaAccessState({
    protectionStatus: resolution.protection.status,
    validationStatus: derivedValidation,
    httpStatus: input.httpStatus,
    isUnresolved,
    isUnsupported:
      derivedValidation === "unsupported" || derivedValidation === "invalid",
    hasPermission: input.hasPermission,
  });

  const isManifest = protocolKind === "hls" || protocolKind === "dash";

  return {
    identity: {
      tabId: input.identity.tabId,
      ...(input.identity.windowId !== undefined
        ? { windowId: input.identity.windowId }
        : {}),
      frameId: input.identity.frameId,
      ...(input.identity.documentId
        ? { documentId: input.identity.documentId }
        : {}),
      ...(input.identity.origin ? { origin: input.identity.origin } : {}),
      ...(input.identity.generation
        ? { generation: input.identity.generation }
        : {}),
      sourceKey: input.identity.sourceKey,
      ...(input.identity.elementId
        ? { elementId: input.identity.elementId }
        : {}),
    },
    provenance: inferProvenance(input, resolution),
    playback,
    transport,
    protocol,
    container,
    protection: {
      status: isEvidenceProtected(resolution.protection.status)
        ? resolution.protection.status
        : "unknown",
      ...(resolution.protection.reason
        ? { reason: resolution.protection.reason }
        : {}),
      confidence: protectionConfidence,
    },
    access,
    validation: derivedValidation,
    metadata: {
      ...(typeof input.duration === "number" &&
      Number.isFinite(input.duration) &&
      input.duration > 0
        ? { duration: input.duration }
        : {}),
      ...(input.dimensions
        ? {
            width: input.dimensions.width,
            height: input.dimensions.height,
          }
        : {}),
      ...(!isManifest &&
      typeof input.observedBytes === "number" &&
      Number.isSafeInteger(input.observedBytes) &&
      input.observedBytes > 0
        ? { observedBytes: input.observedBytes }
        : {}),
      ...(resolution.mimeType ? { mimeType: resolution.mimeType } : {}),
      ...(input.isLive !== undefined ? { isLive: input.isLive } : {}),
      ...(input.httpStatus !== undefined
        ? { httpStatus: input.httpStatus }
        : {}),
    },
    observedAt: now,
    updatedAt: now,
  };
}
