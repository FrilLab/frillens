import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assetTrust,
  assetVerificationState,
  canShowAssetInSafeMode,
  trustReason,
} from "../lib/assets/asset-trust";
import {
  buildHostAccessGroups,
  deriveAcquisitionState,
  isPermissionEligibleFailure,
  isRetryableAfterHostGrant,
  isRetryableUnavailable,
  summarizeAssetCounts,
} from "../lib/assets/host-access";
import {
  formatHostPatternLabel,
  hostPermissionPattern,
  isExactHostPermissionPattern,
} from "../lib/runtime/http-url";
import {
  listGrantedHostPermissions,
  requestHostPermission,
  revokeHostPermission,
} from "../lib/runtime/quick-access";
import type { Asset } from "../types/asset";

function makeAsset(id: number, overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    name: `img-${id}.png`,
    format: "png",
    category: "image",
    size: null,
    sources: ["dom"],
    readable: true,
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("exact host permission patterns and safe host display", () => {
  it("accepts exact http/https host patterns and rejects wildcards, paths, queries, or credentials", () => {
    expect(
      hostPermissionPattern(
        "https://i.namu.wiki/i/secret-path.webp?token=abc&sig=123",
      ),
    ).toBe("https://i.namu.wiki/*");
    expect(isExactHostPermissionPattern("https://i.namu.wiki/*")).toBe(true);
    expect(isExactHostPermissionPattern("http://127.0.0.1/*")).toBe(true);
    expect(isExactHostPermissionPattern("https://*/*")).toBe(false);
    expect(isExactHostPermissionPattern("http://*/*")).toBe(false);
    expect(isExactHostPermissionPattern("<all_urls>")).toBe(false);
    expect(isExactHostPermissionPattern("https://*.namu.wiki/*")).toBe(false);
    expect(isExactHostPermissionPattern("https://i.namu.wiki/path/*")).toBe(
      false,
    );
    expect(
      isExactHostPermissionPattern("https://user:pass@i.namu.wiki/*"),
    ).toBe(false);
    expect(formatHostPatternLabel("https://i.namu.wiki/*")).toBe("i.namu.wiki");
    expect(formatHostPatternLabel("http://cdn.local/*", true)).toBe(
      "http://cdn.local",
    );
  });

  it("routes permission request, revocation, and listing through quick-access without requesting broad scopes", async () => {
    const request = vi.fn().mockResolvedValue(true);
    const remove = vi.fn().mockResolvedValue(true);
    const getAll = vi.fn().mockResolvedValue({
      origins: ["https://i.cdn-a.test/*", "https://*/*", "http://cdn-b.test/*"],
    });
    vi.stubGlobal("chrome", {
      permissions: { request, remove, getAll },
    });

    expect(await requestHostPermission("https://*/*")).toBe("invalid");
    expect(request).not.toHaveBeenCalled();

    expect(await requestHostPermission("https://i.cdn-a.test/*")).toBe(
      "granted",
    );
    expect(request).toHaveBeenCalledExactlyOnceWith({
      origins: ["https://i.cdn-a.test/*"],
    });

    expect(await listGrantedHostPermissions()).toEqual([
      "http://cdn-b.test/*",
      "https://i.cdn-a.test/*",
    ]);

    expect(await revokeHostPermission("https://*/*")).toBe(false);
    expect(await revokeHostPermission("https://i.cdn-a.test/*")).toBe(true);
    expect(remove).toHaveBeenCalledExactlyOnceWith({
      origins: ["https://i.cdn-a.test/*"],
    });
  });
});

describe("orthogonal acquisition and verification states", () => {
  const pattern = "https://cdn.example.test/*";

  it("never classifies missing host permission, denial, revocation, or network failure as Unsafe", () => {
    const failedFetch = makeAsset(1, {
      status: "source_unavailable",
      diagnostic: {
        stage: "network_acquisition",
        status: "source_unavailable",
        reason: "fetch_failed_or_blocked",
      },
    });
    expect(assetTrust(failedFetch)).toBe("unverified");
    expect(assetVerificationState(failedFetch)).toBe("unverified");
    expect(canShowAssetInSafeMode(failedFetch)).toBe(false);

    expect(
      deriveAcquisitionState(failedFetch, {
        permissionPattern: pattern,
        permissionGranted: false,
      }),
    ).toBe("permission_required");
    expect(
      deriveAcquisitionState(failedFetch, {
        permissionPattern: pattern,
        permissionDenied: true,
      }),
    ).toBe("permission_denied");
    expect(
      deriveAcquisitionState(failedFetch, {
        permissionPattern: pattern,
        permissionRevoked: true,
      }),
    ).toBe("permission_revoked");
    expect(
      deriveAcquisitionState(failedFetch, {
        permissionPattern: pattern,
        permissionGranted: true,
      }),
    ).toBe("unavailable");

    expect(
      trustReason({
        ...failedFetch,
        acquisitionState: "permission_required",
      }),
    ).toBe("trustPermissionRequiredReason");
    expect(
      trustReason({
        ...failedFetch,
        acquisitionState: "permission_denied",
      }),
    ).toBe("trustPermissionDeniedReason");
    expect(
      trustReason({
        ...failedFetch,
        acquisitionState: "permission_revoked",
      }),
    ).toBe("trustPermissionRevokedReason");
  });

  it("keeps restricted HTTP responses, redirects, and unsafe payloads ineligible for permission escalation or retry", () => {
    const forbidden = makeAsset(1, {
      status: "export_restricted",
      diagnostic: {
        stage: "network_acquisition",
        status: "export_restricted",
        reason: "http_status_403",
      },
    });
    expect(
      deriveAcquisitionState(forbidden, { permissionPattern: pattern }),
    ).toBe("restricted");
    expect(isPermissionEligibleFailure(forbidden, pattern)).toBe(false);
    expect(isRetryableAfterHostGrant(forbidden, pattern, pattern)).toBe(false);
    expect(isRetryableUnavailable(forbidden, pattern, true)).toBe(false);
    expect(assetTrust(forbidden)).toBe("unverified");

    const redirect = makeAsset(2, {
      status: "source_unavailable",
      diagnostic: {
        stage: "network_acquisition",
        status: "source_unavailable",
        reason: "redirect_requires_observed_destination",
      },
    });
    expect(
      deriveAcquisitionState(redirect, { permissionPattern: pattern }),
    ).toBe("unavailable");
    expect(isPermissionEligibleFailure(redirect, pattern)).toBe(false);
    expect(isRetryableAfterHostGrant(redirect, pattern, pattern)).toBe(false);
    expect(isRetryableUnavailable(redirect, pattern, true)).toBe(false);

    const htmlMasquerade = makeAsset(3, {
      status: "invalid_svg",
      diagnostic: {
        stage: "mime_classification",
        status: "invalid_svg",
        reason: "unsupported_mime",
      },
    });
    expect(assetTrust(htmlMasquerade)).toBe("unsafe");
    expect(isPermissionEligibleFailure(htmlMasquerade, pattern)).toBe(false);
    expect(isRetryableAfterHostGrant(htmlMasquerade, pattern, pattern)).toBe(
      false,
    );

    const badSignature = makeAsset(4, {
      status: "invalid_svg",
      diagnostic: {
        stage: "security_validation",
        status: "invalid_svg",
        reason: "signature_mismatch",
      },
    });
    expect(assetTrust(badSignature)).toBe("unsafe");
    expect(canShowAssetInSafeMode(badSignature)).toBe(false);
    expect(isRetryableAfterHostGrant(badSignature, pattern, pattern)).toBe(
      false,
    );
  });

  it("does not downgrade already-verified assets when host permission is revoked", () => {
    const verified = makeAsset(1, {
      status: "ready",
      formatConfidence: "confirmed",
      size: 2048,
    });
    expect(assetTrust(verified)).toBe("verified");
    expect(
      deriveAcquisitionState(verified, {
        permissionPattern: pattern,
        permissionGranted: false,
        permissionRevoked: true,
      }),
    ).toBe("available");
    expect(isRetryableAfterHostGrant(verified, pattern, pattern)).toBe(false);
  });

  it("groups multi-CDN permission candidates by exact scheme and hostname and summarizes canonical counts without overlap", () => {
    const cdnA = "https://cdn-a.example.test/*";
    const cdnB = "https://cdn-b.example.test/*";
    const cdnBHttp = "http://cdn-b.example.test/*";
    const origins = new Map<number, string>([
      [1, cdnA],
      [2, cdnA],
      [3, cdnB],
      [4, cdnBHttp],
      [5, cdnA],
    ]);
    const failedDiag = {
      stage: "network_acquisition" as const,
      status: "source_unavailable" as const,
      reason: "fetch_failed_or_blocked",
    };
    const assets: Asset[] = [
      makeAsset(1, {
        status: "source_unavailable",
        diagnostic: failedDiag,
        acquisitionState: "permission_required",
      }),
      makeAsset(2, {
        status: "source_unavailable",
        diagnostic: failedDiag,
        acquisitionState: "permission_required",
      }),
      makeAsset(3, {
        status: "source_unavailable",
        diagnostic: failedDiag,
        acquisitionState: "permission_required",
      }),
      makeAsset(4, {
        status: "source_unavailable",
        diagnostic: failedDiag,
        acquisitionState: "permission_required",
      }),
      makeAsset(5, {
        status: "ready",
        formatConfidence: "confirmed",
        acquisitionState: "available",
      }),
      makeAsset(6, {
        status: "ready",
        formatConfidence: "confirmed",
        acquisitionState: "available",
      }),
      makeAsset(7, {
        status: "export_restricted",
        acquisitionState: "restricted",
      }),
      makeAsset(8, {
        status: "invalid_svg",
        diagnostic: {
          stage: "security_validation",
          status: "invalid_svg",
          reason: "signature_mismatch",
        },
        acquisitionState: "available",
      }),
      // Retired media excluded from canonical asset counts.
      makeAsset(9, { category: "video", format: "mp4" }),
    ];

    const groups = buildHostAccessGroups({
      assets,
      assetHostPattern: (id) => origins.get(id) ?? null,
      grantedPatterns: new Set(),
      deniedPatterns: new Set(),
      revokedPatterns: new Set(),
    });
    expect(
      groups.map((g) => [g.displayHost, g.awaitingCount, g.status]),
    ).toEqual([
      ["cdn-a.example.test", 2, "permission_required"],
      ["http://cdn-b.example.test", 1, "permission_required"],
      ["https://cdn-b.example.test", 1, "permission_required"],
    ]);

    const counts = summarizeAssetCounts(assets);
    expect(counts).toEqual({
      detected: 8,
      verified: 2,
      verifying: 0,
      awaitingAccess: 4,
      unavailable: 0,
      restricted: 1,
      unsafe: 1,
      pending: 0,
    });
  });
});
