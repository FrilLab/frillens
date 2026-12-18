import type {
  AcquisitionState,
  Asset,
  AssetSummaryCounts,
  HostAccessGroup,
  HostAccessStatus,
} from "../../types/asset";
import {
  formatHostPatternLabel,
  hostPatternOrigin,
  isExactHostPermissionPattern,
} from "../runtime/http-url";
import { assetTrust, assetVerificationState } from "./asset-trust";
import { extendedFormat } from "./extended-formats";
import { isMediaCategory } from "./media";

const RESTRICTED_HTTP_REASON = /^http_status_(401|403|404|410|451)$/;
const RETRYABLE_UNAVAILABLE_REASONS = new Set([
  "fetch_failed_or_blocked",
  "request_timeout",
  "resource_read_failed",
  "missing_response_body",
  "empty_response",
  "incomplete_response",
  "stream_unavailable",
]);

export interface AcquisitionContext {
  permissionPattern?: string | null;
  permissionGranted?: boolean;
  permissionDenied?: boolean;
  permissionRevoked?: boolean;
}

/**
 * True when an asset's acquisition failed in a way that makes an optional exact-host
 * permission request eligible (without claiming CORS is conclusively the sole cause).
 */
export function isPermissionEligibleFailure(
  asset: Asset,
  permissionPattern: string | null | undefined,
): boolean {
  if (!permissionPattern || !isExactHostPermissionPattern(permissionPattern)) {
    return false;
  }
  if (isMediaCategory(asset.category) || asset.mediaStatus) return false;
  if (extendedFormat(asset.format)) return false;
  if (assetTrust(asset) === "unsafe" || assetTrust(asset) === "verified") {
    return false;
  }
  if (
    asset.status === "export_restricted" ||
    asset.status === "invalid_svg" ||
    asset.status === "size_limit_exceeded" ||
    asset.originalDownloadState === "restricted"
  ) {
    return false;
  }
  const reason = asset.diagnostic?.reason;
  if (reason && RESTRICTED_HTTP_REASON.test(reason)) return false;
  if (reason === "redirect_requires_observed_destination") return false;
  if (reason === "permission_revoked") return true;
  if (reason === "fetch_failed_or_blocked") return true;
  if (reason === "sprite_permission_required") return true;
  // Large-raster cross-origin streaming fetch failure before host permission is granted.
  if (
    reason === "stream_unavailable" &&
    asset.status === "source_unavailable" &&
    !asset.acquisition?.some(
      (attempt) =>
        attempt.strategy === "extension_host" &&
        attempt.permission === "granted",
    )
  ) {
    return true;
  }
  // Advanced asset thumbnail read failed before host permission was granted (no specific diagnostic reason).
  const latestAttempt = asset.acquisition?.at(-1);
  if (
    !reason &&
    latestAttempt?.strategy === "page_cors" &&
    latestAttempt.outcome === "unavailable" &&
    latestAttempt.permission === "unavailable" &&
    latestAttempt.httpStatus === undefined &&
    (asset.status === "source_unavailable" ||
      asset.advancedThumbnailStatus === "unavailable")
  ) {
    return true;
  }
  return false;
}

/**
 * Derive acquisition availability independently of payload verification trust.
 * Missing host permission or network errors never promote or downgrade payload safety.
 */
export function deriveAcquisitionState(
  asset: Asset,
  context: AcquisitionContext = {},
): AcquisitionState {
  const {
    permissionPattern = null,
    permissionGranted = false,
    permissionDenied = false,
    permissionRevoked = false,
  } = context;
  const reason = asset.diagnostic?.reason;
  const trust = assetTrust(asset);

  if (
    asset.status === "export_restricted" ||
    asset.diagnostic?.status === "export_restricted" ||
    asset.originalDownloadState === "restricted" ||
    asset.mediaStatus === "protected" ||
    (reason !== undefined && RESTRICTED_HTTP_REASON.test(reason))
  ) {
    return "restricted";
  }

  // Already-verified bytes remain available; permission revocation must not mark
  // previously validated bytes as malicious or erase their verification status.
  if (trust === "verified") return "available";

  // Payload was acquired and rejected for security/MIME/signature reasons.
  if (trust === "unsafe") return "available";

  if (reason === "permission_revoked") {
    return !permissionPattern || permissionGranted
      ? "unavailable"
      : "permission_revoked";
  }

  if (isPermissionEligibleFailure(asset, permissionPattern)) {
    if (permissionRevoked && !permissionGranted) return "permission_revoked";
    if (permissionDenied && !permissionGranted) return "permission_denied";
    if (!permissionGranted) return "permission_required";
    // Permission is already granted, yet acquisition still failed.
    return "unavailable";
  }

  if (
    asset.svgDependencyStatus === "awaiting_dependency" &&
    asset.status === undefined &&
    !asset.diagnostic
  ) {
    return "available";
  }

  if (
    asset.status === "source_unavailable" ||
    asset.advancedThumbnailStatus === "unavailable" ||
    asset.readable === false
  ) {
    return "unavailable";
  }

  return "available";
}

/**
 * True when an observed asset on a newly authorized host should be automatically
 * reverified through the bounded verification queue.
 */
export function isRetryableAfterHostGrant(
  asset: Asset,
  assetPattern: string | null | undefined,
  grantedPattern: string,
): boolean {
  if (!assetPattern || assetPattern !== grantedPattern) return false;
  if (isMediaCategory(asset.category) || asset.mediaStatus) return false;
  if (extendedFormat(asset.format)) return false;
  const trust = assetTrust(asset);
  if (trust === "verified" || trust === "unsafe") return false;
  if (
    asset.status === "export_restricted" ||
    asset.status === "invalid_svg" ||
    asset.status === "size_limit_exceeded" ||
    asset.originalDownloadState === "restricted"
  ) {
    return false;
  }
  const reason = asset.diagnostic?.reason;
  if (reason && RESTRICTED_HTTP_REASON.test(reason)) return false;
  if (reason === "redirect_requires_observed_destination") return false;
  if (
    asset.acquisitionState === "restricted" ||
    asset.status === "loading" ||
    asset.advancedThumbnailStatus === "checking" ||
    asset.validationStage === "checking"
  ) {
    return false;
  }
  return (
    asset.acquisitionState === "permission_required" ||
    asset.acquisitionState === "permission_denied" ||
    asset.acquisitionState === "permission_revoked" ||
    asset.svgDependencyStatus === "permission_required" ||
    asset.svgDependencyStatus === "awaiting_dependency" ||
    isPermissionEligibleFailure(asset, assetPattern) ||
    (asset.status === undefined && !asset.diagnostic)
  );
}

/**
 * True when an already-authorized (or same-origin) asset failed with a potentially
 * transient acquisition error and may be explicitly retried by the user.
 */
export function isRetryableUnavailable(
  asset: Asset,
  permissionPattern: string | null | undefined,
  permissionGranted: boolean,
): boolean {
  if (isMediaCategory(asset.category) || asset.mediaStatus) return false;
  const trust = assetTrust(asset);
  if (trust === "verified" || trust === "unsafe") return false;
  if (
    permissionPattern &&
    !permissionGranted &&
    isPermissionEligibleFailure(asset, permissionPattern)
  ) {
    return false;
  }
  if (
    asset.status === "export_restricted" ||
    asset.status === "invalid_svg" ||
    asset.status === "size_limit_exceeded" ||
    asset.status === "loading" ||
    asset.originalDownloadState === "restricted"
  ) {
    return false;
  }
  const reason = asset.diagnostic?.reason;
  if (reason && RESTRICTED_HTTP_REASON.test(reason)) return false;
  if (reason === "redirect_requires_observed_destination") return false;
  if (reason && !RETRYABLE_UNAVAILABLE_REASONS.has(reason)) return false;
  return (
    asset.acquisitionState === "unavailable" ||
    asset.status === "source_unavailable" ||
    asset.advancedThumbnailStatus === "unavailable"
  );
}

export interface BuildHostGroupsInput {
  assets: readonly Asset[];
  assetHostPattern: (assetId: number) => string | null;
  grantedPatterns: ReadonlySet<string>;
  deniedPatterns: ReadonlySet<string>;
  revokedPatterns: ReadonlySet<string>;
  requestingPatterns?: ReadonlySet<string>;
  retryingPatterns?: ReadonlySet<string>;
}

/**
 * Group observed cross-origin assets by exact scheme + hostname match pattern.
 * Only exposes readable hostnames (never paths, signed queries, or tokens).
 */
export function buildHostAccessGroups({
  assets,
  assetHostPattern,
  grantedPatterns,
  deniedPatterns,
  revokedPatterns,
  requestingPatterns = new Set(),
  retryingPatterns = new Set(),
}: BuildHostGroupsInput): HostAccessGroup[] {
  const seenIds = new Set<number>();
  const byPattern = new Map<string, Asset[]>();
  for (const asset of assets) {
    if (seenIds.has(asset.id)) continue;
    seenIds.add(asset.id);
    if (isMediaCategory(asset.category)) continue;
    const pattern = assetHostPattern(asset.id);
    if (!pattern || !isExactHostPermissionPattern(pattern)) continue;
    const list = byPattern.get(pattern);
    if (list) list.push(asset);
    else byPattern.set(pattern, [asset]);
  }

  // Disambiguate http:// vs https:// when both schemes exist for the same hostname,
  // or when a non-HTTPS scheme is observed.
  const hostnameSchemes = new Map<string, Set<string>>();
  for (const pattern of byPattern.keys()) {
    const url = new URL(pattern.slice(0, -1));
    const schemes = hostnameSchemes.get(url.hostname) ?? new Set();
    schemes.add(url.protocol);
    hostnameSchemes.set(url.hostname, schemes);
  }

  const groups: HostAccessGroup[] = [];
  for (const [pattern, items] of byPattern) {
    const origin = hostPatternOrigin(pattern);
    if (!origin) continue;
    const url = new URL(origin);
    const includeScheme =
      url.protocol !== "https:" ||
      (hostnameSchemes.get(url.hostname)?.size ?? 0) > 1;
    const displayHost = formatHostPatternLabel(pattern, includeScheme);
    const permissionGranted = grantedPatterns.has(pattern);
    const permissionDenied = !permissionGranted && deniedPatterns.has(pattern);
    const permissionRevoked =
      !permissionGranted && revokedPatterns.has(pattern);

    let awaitingCount = 0;
    let verifiedCount = 0;
    let verifyingCount = 0;
    let unavailableCount = 0;
    let imagesOnly = true;

    for (const asset of items) {
      const verification = assetVerificationState(asset);
      const cachedAcquisition = asset.acquisitionState;
      const acquisition =
        cachedAcquisition &&
        !(
          permissionGranted &&
          (cachedAcquisition === "permission_required" ||
            cachedAcquisition === "permission_denied" ||
            cachedAcquisition === "permission_revoked")
        )
          ? cachedAcquisition
          : deriveAcquisitionState(asset, {
              permissionPattern: pattern,
              permissionGranted,
              permissionDenied,
              permissionRevoked,
            });
      if (verification === "verified") {
        verifiedCount++;
      } else if (verification === "verifying") {
        verifyingCount++;
      } else if (
        !permissionGranted &&
        verification !== "unsafe" &&
        (acquisition === "permission_required" ||
          acquisition === "permission_denied" ||
          acquisition === "permission_revoked")
      ) {
        awaitingCount++;
      } else if (isRetryableUnavailable(asset, pattern, permissionGranted)) {
        unavailableCount++;
      }
      if (
        !["image", "animation", "vector"].includes(asset.category) &&
        ((!permissionGranted &&
          (acquisition === "permission_required" ||
            acquisition === "permission_denied" ||
            acquisition === "permission_revoked")) ||
          isRetryableUnavailable(asset, pattern, permissionGranted))
      ) {
        imagesOnly = false;
      }
    }

    let status: HostAccessStatus;
    if (requestingPatterns.has(pattern)) {
      status = "requesting";
    } else if (
      permissionGranted &&
      (retryingPatterns.has(pattern) || verifyingCount > 0)
    ) {
      status = "retrying";
    } else if (permissionGranted && unavailableCount > 0) {
      status = "unavailable";
    } else if (permissionGranted) {
      status = "granted";
    } else if (permissionRevoked && awaitingCount > 0) {
      status = "revoked";
    } else if (permissionDenied && awaitingCount > 0) {
      status = "denied";
    } else if (awaitingCount > 0) {
      status = "permission_required";
    } else if (unavailableCount > 0) {
      status = "unavailable";
    } else {
      continue;
    }

    groups.push({
      pattern,
      origin,
      displayHost,
      assetIds: items.map((item) => item.id),
      awaitingCount,
      verifiedCount,
      verifyingCount,
      unavailableCount,
      imagesOnly,
      status,
      permissionGranted,
    });
  }

  const priority = (status: HostAccessStatus): number => {
    switch (status) {
      case "permission_required":
        return 0;
      case "revoked":
        return 1;
      case "requesting":
        return 2;
      case "retrying":
        return 3;
      case "denied":
        return 4;
      case "unavailable":
        return 5;
      case "granted":
        return 6;
    }
  };

  return groups.sort(
    (a, b) =>
      priority(a.status) - priority(b.status) ||
      b.awaitingCount - a.awaitingCount ||
      b.unavailableCount - a.unavailableCount ||
      a.displayHost.localeCompare(b.displayHost),
  );
}

/**
 * True when a host group currently requires an actionable optional host permission grant.
 * Already-authorized hosts, retrying/verifying hosts, and ordinary network failures are excluded.
 */
export function isPendingHostAccessGroup(group: HostAccessGroup): boolean {
  if (group.permissionGranted || group.awaitingCount <= 0) return false;
  return (
    group.status === "permission_required" ||
    group.status === "denied" ||
    group.status === "revoked" ||
    group.status === "requesting"
  );
}

export interface SummarizeAssetCountsOptions {
  assetHostPattern?: (assetId: number) => string | null;
  grantedPatterns?: ReadonlySet<string>;
}

/**
 * Derive canonical current-document asset counters without double-counting
 * duplicate URLs or overlapping acquisition/verification states.
 */
export function summarizeAssetCounts(
  assets: readonly Asset[],
  options?: SummarizeAssetCountsOptions,
): AssetSummaryCounts {
  let detected = 0;
  let verified = 0;
  let verifying = 0;
  let awaitingAccess = 0;
  let unavailable = 0;
  let restricted = 0;
  let unsafe = 0;
  let pending = 0;
  const seenIds = new Set<number>();

  for (const asset of assets) {
    if (seenIds.has(asset.id)) continue;
    seenIds.add(asset.id);
    if (isMediaCategory(asset.category)) continue;
    detected++;
    const verification = assetVerificationState(asset);
    if (verification === "verified") {
      verified++;
      continue;
    }
    if (verification === "unsafe") {
      unsafe++;
      continue;
    }
    if (verification === "verifying") {
      verifying++;
      continue;
    }
    const acquisition = asset.acquisitionState;
    if (
      acquisition === "permission_required" ||
      acquisition === "permission_denied" ||
      acquisition === "permission_revoked"
    ) {
      const pattern = options?.assetHostPattern?.(asset.id);
      if (pattern && options?.grantedPatterns?.has(pattern)) {
        unavailable++;
      } else {
        awaitingAccess++;
      }
      continue;
    }
    if (acquisition === "restricted") {
      restricted++;
      continue;
    }
    if (acquisition === "unavailable") {
      unavailable++;
      continue;
    }
    if (verification === "pending") {
      pending++;
    }
  }

  return {
    detected,
    verified,
    verifying,
    awaitingAccess,
    unavailable,
    restricted,
    unsafe,
    pending,
  };
}
