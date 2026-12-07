import type {
  MediaAccessState,
  MediaEvidence,
  UserFacingMediaDiagnosticState,
} from "../../../types/media-evidence";
import type {
  ProtectionStatus,
  VideoValidationStatus,
} from "../../../types/video";

/**
 * Returns true if the protection status represents a blocked/protected media state.
 */
export function isEvidenceProtected(status: ProtectionStatus): boolean {
  return (
    status === "encrypted_hls" ||
    status === "dash_content_protection" ||
    status === "eme_protected" ||
    status === "platform_restricted"
  );
}

/**
 * Derives the orthogonal `MediaAccessState` from protection, validation,
 * HTTP denial, and playback/protocol observations.
 *
 * Security invariant: protection and access denial always take precedence.
 */
export function deriveMediaAccessState(params: {
  protectionStatus: ProtectionStatus;
  validationStatus: VideoValidationStatus;
  httpStatus?: number | undefined;
  isUnresolved?: boolean | undefined;
  isUnsupported?: boolean | undefined;
  hasPermission?: boolean | undefined;
}): MediaAccessState {
  if (isEvidenceProtected(params.protectionStatus)) {
    return "protected";
  }

  if (
    params.httpStatus === 401 ||
    params.httpStatus === 403 ||
    params.hasPermission === false
  ) {
    return "access_denied";
  }

  if (
    params.isUnsupported ||
    params.validationStatus === "unsupported" ||
    params.validationStatus === "invalid"
  ) {
    return "unsupported";
  }

  if (params.validationStatus === "blocked") {
    return "protected";
  }

  if (params.validationStatus === "validated") {
    return "validated";
  }

  if (params.validationStatus === "partially_validated") {
    return "partially_inspected";
  }

  if (params.isUnresolved) {
    return "unresolved";
  }

  return "observed";
}

/**
 * Maps a `MediaEvidence` snapshot to a single honest user-facing diagnostic state.
 * Never presents guesses as confirmed availability; never enables actions.
 */
export function deriveUserFacingDiagnosticState(
  evidence: MediaEvidence,
  options: {
    permissionRequired?: boolean | undefined;
    frameNotInspected?: boolean | undefined;
  } = {},
): UserFacingMediaDiagnosticState {
  if (
    evidence.access === "protected" ||
    isEvidenceProtected(evidence.protection.status)
  ) {
    return "protected_media";
  }

  if (options.permissionRequired) {
    return "permission_required";
  }

  if (evidence.access === "access_denied") {
    return "access_denied";
  }

  if (options.frameNotInspected) {
    return "frame_not_inspected";
  }

  if (evidence.access === "unsupported") {
    return "unsupported_source";
  }

  if (evidence.protocol.kind === "hls" || evidence.protocol.kind === "dash") {
    return "manifest_detected";
  }

  if (
    evidence.access === "unresolved" ||
    evidence.playback.kind === "confirmed_mse" ||
    evidence.playback.kind === "potential_mse" ||
    evidence.playback.kind === "media_stream"
  ) {
    return "streaming_unresolved";
  }

  if (
    evidence.protocol.kind === "progressive" ||
    evidence.playback.kind === "ordinary_blob" ||
    evidence.access === "validated" ||
    evidence.access === "partially_inspected"
  ) {
    return "source_available";
  }

  return "streaming_unresolved";
}
