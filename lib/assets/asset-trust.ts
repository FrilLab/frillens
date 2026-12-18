import type { Asset } from "../../types/asset";
import { extendedFormat } from "./extended-formats";
import { isMediaAsset } from "./media";
import { maxBytesForFormat } from "./resource";
import type { SvgDiagnostic } from "./svg/types";

export type AssetTrust = "verified" | "unverified" | "unsafe";

export type AssetVerificationState = AssetTrust | "pending" | "verifying";

export function diagnosticTrust(
  diagnostic: SvgDiagnostic | undefined,
): AssetTrust {
  if (!diagnostic) return "unverified";
  if (diagnostic.status === "size_limit_exceeded") return "unverified";
  // An incomplete or unsupported media container is not evidence of malice.
  if (diagnostic.reason === "unsupported_or_incomplete_media_container") {
    return "unverified";
  }
  if (
    diagnostic.stage === "sanitization" ||
    diagnostic.stage === "security_validation" ||
    diagnostic.reason === "signature_mismatch" ||
    diagnostic.reason === "unexpected_mime" ||
    diagnostic.reason === "unsupported_mime"
  ) {
    return "unsafe";
  }
  return "unverified";
}

export function assetTrust(asset: Asset): AssetTrust {
  if (isMediaAsset(asset) || asset.mediaStatus) return "unverified";
  if (asset.validationStage === "invalid") return "unsafe";
  if (asset.diagnostic) return diagnosticTrust(asset.diagnostic);
  if (
    asset.originalDownloadState === "unverified_allowed" ||
    asset.originalDownloadState === "restricted" ||
    (asset.validationStage && asset.validationStage !== "payload_validated")
  )
    return "unverified";
  if (extendedFormat(asset.format)) return "unverified";
  if (asset.format === "glb" || asset.format === "gltf") return "unverified";
  const metadata = asset.advancedMetadata;
  if (
    (asset.format === "hdr" || asset.format === "ktx2") &&
    metadata?.kind !== "texture"
  )
    return "unverified";
  if (
    metadata &&
    (metadata.kind === "model" || metadata.coverage !== "validated_payload")
  )
    return "unverified";
  if (
    asset.status === "ready" &&
    asset.formatConfidence === "confirmed" &&
    asset.format !== "unknown"
  ) {
    return "verified";
  }
  return "unverified";
}

export function canShowAssetInSafeMode(asset: Asset): boolean {
  const trust = assetTrust(asset);
  return (
    trust === "verified" ||
    (trust === "unverified" &&
      (asset.format === "glb" || asset.format === "gltf") &&
      asset.category === "model" &&
      asset.status === "ready" &&
      asset.formatConfidence === "confirmed" &&
      !asset.diagnostic &&
      asset.originalDownloadState !== "restricted" &&
      asset.validationStage !== "header_inspected" &&
      asset.advancedMetadata?.kind === "model" &&
      asset.advancedMetadata.coverage === "structural" &&
      asset.advancedMetadata.previewAdmitted === true)
  );
}

/** Presentation only: do not use progress labels as download trust decisions. */
export function assetVerificationState(asset: Asset): AssetVerificationState {
  const trust = assetTrust(asset);
  if (trust !== "unverified") return trust;
  if (
    asset.status === "loading" ||
    asset.advancedThumbnailStatus === "checking" ||
    asset.validationStage === "checking"
  ) {
    return "verifying";
  }
  if (
    asset.svgDependencyStatus === "awaiting_dependency" &&
    asset.status === undefined &&
    !asset.diagnostic
  ) {
    return "pending";
  }
  if (
    asset.status ||
    asset.diagnostic ||
    asset.advancedThumbnailStatus ||
    asset.advancedMetadata ||
    (asset.validationStage && asset.validationStage !== "not_checked") ||
    asset.acquisition?.length
  ) {
    return "unverified";
  }
  return "pending";
}

/** A declared variant is eligible only for bounded ordinary image reads. */
export function canAutoVerifyDeclaredImage(asset: Asset): boolean {
  return (
    Boolean(asset.declaredImage) &&
    asset.readable !== false &&
    ["png", "jpeg", "webp", "gif", "avif", "bmp", "ico", "svg"].includes(
      asset.format,
    ) &&
    ["image", "animation", "vector"].includes(asset.category) &&
    withinAutomaticPreviewLimit(asset)
  );
}

/** Keep unknown resources in the existing list. Use available evidence to
 * decide whether an automatic body read is warranted, not whether it is safe.
 * Computed CSS image references are evidence even without a file extension.
 * The session still requires observed URLs and origin/permission checks.
 */
export function hasPreviewEvidence(asset: Asset): boolean {
  if (asset.declaredImage) return canAutoVerifyDeclaredImage(asset);
  return Boolean(
    asset.format !== "unknown" ||
      asset.dimensions ||
      asset.observedSize ||
      asset.sources.some((source) =>
        ["network", "data", "blob", "inline", "background"].includes(source),
      ),
  );
}

const STREAMABLE_RASTER_FORMATS = new Set([
  "png",
  "jpeg",
  "webp",
  "gif",
  "avif",
]);

/** A checked response does not establish trust in a later URL download. */
export function hasStreamValidatedRaster(asset: Asset): boolean {
  return (
    STREAMABLE_RASTER_FORMATS.has(asset.format) &&
    asset.status === "ready" &&
    asset.validationStage === "container_validated" &&
    asset.originalDownloadState === "unverified_allowed" &&
    !asset.diagnostic &&
    !asset.mediaStatus
  );
}

export function withinAutomaticPreviewLimit(asset: Asset): boolean {
  return (
    (asset.size ?? asset.observedSize ?? 0) <= maxBytesForFormat(asset.format)
  );
}

/** An observed format and byte count are not content validation. */
export function needsPreviewVerification(asset: Asset): boolean {
  if (isMediaAsset(asset) || asset.mediaStatus) return false;
  const canVerify =
    withinAutomaticPreviewLimit(asset) ||
    STREAMABLE_RASTER_FORMATS.has(asset.format);
  return (
    hasPreviewEvidence(asset) &&
    canVerify &&
    !extendedFormat(asset.format) &&
    !asset.diagnostic &&
    asset.status === undefined &&
    !asset.advancedThumbnailStatus &&
    !advancedPreviewIssue(asset)
  );
}

export function advancedPreviewIssue(asset: Asset) {
  if (asset.advancedThumbnailStatus === "rendering_failed")
    return "advancedPreviewUnavailable";
  if (asset.advancedThumbnailStatus === "limit") return "advancedPreviewLimit";
  if (asset.advancedThumbnailStatus === "unavailable")
    return "advancedPreviewUnavailable";
  return undefined;
}

export function trustReason(asset: Asset): string {
  const diagnostic = asset.diagnostic;
  if (diagnostic?.status === "size_limit_exceeded") return "trustLimitReason";
  if (diagnostic?.stage === "sanitization") return "trustSanitizedReason";
  if (diagnostic?.reason === "signature_mismatch")
    return "trustSignatureMismatchReason";
  if (
    diagnostic?.reason === "unsupported_mime" ||
    diagnostic?.reason === "unexpected_mime"
  )
    return "trustMimeMismatchReason";
  if (
    diagnostic?.reason === "unrecognized_image_format" ||
    diagnostic?.reason === "unsupported_image_format"
  )
    return "trustUnknownReason";
  if (assetTrust(asset) === "unsafe") return "trustUnsafeReason";
  if (asset.mediaStatus) return `media_${asset.mediaStatus}`;
  if (diagnostic?.reason === "missing_symbol")
    return "trustSvgMissingSymbolReason";
  if (diagnostic?.reason === "unsupported_external_dependency")
    return "trustSvgUnsupportedDependencyReason";
  if (diagnostic?.reason === "sprite_source_unavailable")
    return "trustSvgSpriteUnavailableReason";
  if (
    diagnostic?.status === "invalid_svg" ||
    asset.status === "invalid_svg" ||
    asset.svgDependencyStatus === "invalid_svg"
  )
    return "trustInvalidSvgReason";
  if (
    asset.svgDependencyStatus === "awaiting_dependency" &&
    !diagnostic &&
    asset.status !== "source_unavailable"
  )
    return "trustSvgAwaitingDependencyReason";
  if (asset.format === "unknown") return "trustUnknownReason";
  if (extendedFormat(asset.format) && !diagnostic) return "trustExtendedReason";
  if (asset.status === "size_limit_exceeded") return "trustLimitReason";
  if (asset.acquisitionState === "permission_required")
    return "trustPermissionRequiredReason";
  if (asset.acquisitionState === "permission_denied")
    return "trustPermissionDeniedReason";
  if (asset.acquisitionState === "permission_revoked")
    return "trustPermissionRevokedReason";
  if (asset.acquisitionState === "restricted") return "trustRestrictedReason";
  if (
    diagnostic ||
    asset.status === "source_unavailable" ||
    asset.readable === false
  ) {
    return "trustUnavailableReason";
  }
  if (asset.modelPreviewFailure) {
    return `modelPreviewFailure_${asset.modelPreviewFailure}`;
  }
  if (asset.advancedMetadata && assetTrust(asset) === "unverified")
    return "advancedCoverageReason";
  const previewIssue = advancedPreviewIssue(asset);
  if (previewIssue)
    return previewIssue === "advancedPreviewLimit"
      ? "advancedPreviewLimitReason"
      : "advancedPreviewUnavailableReason";
  return "trustPendingReason";
}
