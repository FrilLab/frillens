import type { Asset } from "../../types/asset";
import { extendedFormat } from "./extended-formats";
import type { SvgDiagnostic } from "./svg/types";

export type AssetTrust = "verified" | "unverified" | "unsafe";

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
  if (asset.mediaStatus === "protected") return "unverified";
  if (asset.diagnostic) return diagnosticTrust(asset.diagnostic);
  if (extendedFormat(asset.format)) return "unverified";
  if (
    asset.status === "ready" &&
    asset.formatConfidence === "confirmed" &&
    asset.format !== "unknown"
  ) {
    return "verified";
  }
  return "unverified";
}

/** An observed format and byte count are not content validation. */
export function needsPreviewVerification(asset: Asset): boolean {
  return (
    asset.format !== "unknown" &&
    !extendedFormat(asset.format) &&
    !asset.diagnostic &&
    asset.status === undefined
  );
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
  if (asset.format === "unknown") return "trustUnknownReason";
  if (extendedFormat(asset.format) && !diagnostic) return "trustExtendedReason";
  if (asset.status === "size_limit_exceeded") return "trustLimitReason";
  if (
    diagnostic ||
    asset.status === "source_unavailable" ||
    asset.readable === false
  ) {
    return "trustUnavailableReason";
  }
  return "trustPendingReason";
}
