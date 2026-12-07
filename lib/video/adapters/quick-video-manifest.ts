import type { Asset } from "../../../types/asset";
import type { MediaEvidence } from "../../../types/media-evidence";
import type { VideoAsset } from "../../../types/video";
import { mergeMediaEvidence } from "../discovery/evidence-merge";
import { detectManifestKind } from "../discovery/manifest-detector";
import { buildMediaEvidence } from "../discovery/media-evidence";
import { resolveObservedCandidatePrefix } from "../discovery/source-resolution";
import { computeMediaCapabilities } from "../inspection/format-detector";
import { containerFileExtension } from "../processing/codec-compat";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import { parseHlsManifest } from "../protocols/hls/hls-parser";
import { fetchBoundedManifestText } from "../protocols/manifest-fetcher";
import {
  assertMediaDownloadAllowed,
  createVideoError,
  isProtectionBlocked,
  sanitizeVideoFilename,
  type UrlPolicyOptions,
} from "../security/media-policy";
import { detectProtectedMedia } from "../security/protected-media-detector";
import { buildVideoAssetsFromFrilLensAssets } from "./asset-bridge";

export function resolveAssetVideoUrl(
  _asset: Asset,
  sourceUrl: string | null | undefined,
  sourceIdentity: string | null | undefined,
): string | undefined {
  if (sourceUrl) return sourceUrl;
  if (sourceIdentity?.startsWith("media:")) {
    return sourceIdentity.slice("media:".length);
  }
  return undefined;
}

export function isVideoDownloadEligible(
  asset: Asset,
  resolvedUrl: string | undefined,
): boolean {
  if (!resolvedUrl) return false;
  if (asset.category !== "video" && asset.category !== "audio") return false;
  if (asset.mediaStatus === "unresolved_stream") return false;
  return Boolean(
    asset.mediaStatus === "stream_manifest" ||
      asset.mediaStatus === "protected" ||
      asset.format === "hls" ||
      asset.format === "dash" ||
      asset.readable ||
      (!asset.mediaStatus &&
        asset.format === "unknown" &&
        /^https?:/i.test(resolvedUrl)),
  );
}

export function buildBaseVideoAsset(params: {
  asset: Asset;
  allAssets: readonly Asset[];
  tabId: number;
  windowId?: number | undefined;
  frameId?: number | undefined;
  documentId?: string | undefined;
  generation?: string | undefined;
  pageUrl?: string | undefined;
  origin?: string | undefined;
  resolveSourceUrl: (asset: Asset) => string | undefined;
}): VideoAsset | null {
  const shared = {
    tabId: params.tabId,
    ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
    ...(params.frameId !== undefined ? { frameId: params.frameId } : {}),
    ...(params.documentId ? { documentId: params.documentId } : {}),
    ...(params.generation ? { generation: params.generation } : {}),
    ...(params.pageUrl ? { pageUrl: params.pageUrl } : {}),
    ...(params.origin ? { origin: params.origin } : {}),
    resolveSourceUrl: params.resolveSourceUrl,
  };
  const grouped = buildVideoAssetsFromFrilLensAssets({
    assets: params.allAssets,
    ...shared,
  });
  const matched = grouped.find((entry) =>
    entry.linkedAssetIds.includes(params.asset.id),
  );
  if (matched) return matched;

  const single = buildVideoAssetsFromFrilLensAssets({
    assets: [params.asset],
    ...shared,
  });
  return single[0] ?? null;
}

function refineAssetEvidence(
  asset: VideoAsset,
  update: Parameters<typeof buildMediaEvidence>[0],
): MediaEvidence {
  const incoming = buildMediaEvidence(update);
  if (!asset.evidence) return incoming;
  return mergeMediaEvidence(asset.evidence, incoming).merged;
}

export async function inspectVideoAssetManifest(
  base: VideoAsset,
  options: {
    signal: AbortSignal;
    urlPolicy?: UrlPolicyOptions | undefined;
  },
): Promise<VideoAsset> {
  if (isProtectionBlocked(base.protectionStatus)) return base;
  const manifestUrl = base.manifestUrl ?? base.sourceUrl;
  if (!manifestUrl) return base;

  const urlCheck = assertMediaDownloadAllowed(
    manifestUrl,
    base.protectionStatus,
    base.pageUrl,
    options.urlPolicy,
  );
  if (!urlCheck.ok) {
    throw urlCheck.error;
  }

  let targetBase = base;

  // For explicitly selected, already-observed HTTP(S) candidates with missing or
  // ambiguous metadata, run a bounded 64 KiB prefix check before deciding.
  if (targetBase.protocol === "unknown" && /^https?:/i.test(manifestUrl)) {
    const probed = await resolveObservedCandidatePrefix(manifestUrl, {
      pageUrl: targetBase.pageUrl,
      signal: options.signal,
      urlPolicy: options.urlPolicy,
    });
    if (probed.resolution.protection.blocked) {
      return {
        ...targetBase,
        protectionStatus: probed.resolution.protection.status,
        protectionReason: probed.resolution.protection.reason,
        validationStatus: "blocked",
        evidence: refineAssetEvidence(targetBase, {
          identity: targetBase.evidence?.identity ?? {
            tabId: targetBase.tabId,
            frameId: targetBase.frameId ?? 0,
            origin: targetBase.origin,
            sourceKey: manifestUrl,
          },
          source: {
            url: manifestUrl,
            pageUrl: targetBase.pageUrl,
            contentType: probed.contentType,
          },
          resolution: probed.resolution,
          provenance: ["header_prefix"],
          httpFetchConfirmed: true,
          validationStatus: "blocked",
        }),
        capabilities: {
          ...targetBase.capabilities,
          canStreamDownload: false,
          canRecordLive: false,
          canPreview: false,
          canDirectDownload: false,
        },
      };
    }
    if (
      probed.resolution.protocol === "hls" ||
      probed.resolution.protocol === "dash"
    ) {
      targetBase = {
        ...targetBase,
        protocol: probed.resolution.protocol,
        container: probed.resolution.container,
        manifestUrl,
      };
    } else if (probed.resolution.protocol === "progressive") {
      // A 64 KiB prefix check cannot prove the entire file is unprotected or
      // fully valid; preserve protectionStatus="unknown" and partial validation.
      const capabilities = computeMediaCapabilities({
        protocol: "progressive",
        container: probed.resolution.container,
        protectionStatus: "unknown",
      });
      const resolvedExt = containerFileExtension(probed.resolution.container);
      return {
        ...targetBase,
        protocol: "progressive",
        container: probed.resolution.container,
        protectionStatus: "unknown",
        ...(resolvedExt
          ? {
              filename: sanitizeVideoFilename(
                targetBase.title || targetBase.filename,
                resolvedExt,
              ),
            }
          : {}),
        ...(probed.totalLength !== undefined
          ? { fileSize: probed.totalLength }
          : {}),
        variants: [
          {
            id: `${targetBase.id}-progressive`,
            label: targetBase.dimensions?.height
              ? `${targetBase.dimensions.height}p`
              : probed.resolution.container.toUpperCase(),
            url: manifestUrl,
            container: probed.resolution.container,
            mimeType: probed.resolution.mimeType ?? probed.contentType,
            width: targetBase.dimensions?.width,
            height: targetBase.dimensions?.height,
            estimatedBytes: probed.totalLength ?? targetBase.fileSize,
          },
        ],
        metadata: {
          ...targetBase.metadata,
          container: probed.resolution.container,
          mimeType: probed.resolution.mimeType ?? probed.contentType,
          ...(probed.totalLength !== undefined
            ? { fileSize: probed.totalLength }
            : {}),
          validationScope: "partial",
        },
        validationStatus: "partially_validated",
        evidence: refineAssetEvidence(targetBase, {
          identity: targetBase.evidence?.identity ?? {
            tabId: targetBase.tabId,
            frameId: targetBase.frameId ?? 0,
            origin: targetBase.origin,
            sourceKey: manifestUrl,
          },
          source: {
            url: manifestUrl,
            pageUrl: targetBase.pageUrl,
            contentType: probed.contentType,
          },
          resolution: probed.resolution,
          provenance: ["header_prefix"],
          httpFetchConfirmed: true,
          observedBytes: probed.totalLength ?? targetBase.fileSize,
          validationStatus: "partially_validated",
        }),
        capabilities,
      };
    } else {
      return targetBase;
    }
  }

  if (targetBase.protocol === "hls" || targetBase.protocol === "dash") {
    const text = await fetchBoundedManifestText(manifestUrl, {
      pageUrl: targetBase.pageUrl,
      signal: options.signal,
      urlPolicy: options.urlPolicy,
    });
    // Verify actual manifest syntax from response body rather than trusting MIME alone.
    const detectedKind = detectManifestKind({ bodyPrefix: text });
    if (!detectedKind) {
      throw createVideoError(
        "INVALID_MANIFEST",
        "manifest_format_unrecognized",
      );
    }

    if (detectedKind === "hls") {
      const parsed = parseHlsManifest(text, manifestUrl);
      if (parsed.encryption) {
        const assessment = detectProtectedMedia({
          hlsEncryptionMethod: parsed.encryption.method,
        });
        if (assessment.blocked) {
          return {
            ...targetBase,
            protocol: "hls",
            container: "hls",
            protectionStatus: assessment.status,
            protectionReason: assessment.reason,
            validationStatus: "blocked",
            evidence: refineAssetEvidence(targetBase, {
              identity: targetBase.evidence?.identity ?? {
                tabId: targetBase.tabId,
                frameId: targetBase.frameId ?? 0,
                origin: targetBase.origin,
                sourceKey: manifestUrl,
              },
              source: {
                url: manifestUrl,
                pageUrl: targetBase.pageUrl,
                hlsEncryptionMethod: parsed.encryption.method,
              },
              provenance: ["manifest"],
              httpFetchConfirmed: true,
              validationStatus: "blocked",
            }),
            capabilities: {
              ...targetBase.capabilities,
              canStreamDownload: false,
              canRecordLive: false,
              canPreview: false,
              canDirectDownload: false,
            },
          };
        }
      }

      if (parsed.kind === "master") {
        let isLive = false;
        let duration = targetBase.metadata.duration;
        const firstVariant = parsed.variants[0];
        if (firstVariant) {
          try {
            const childText = await fetchBoundedManifestText(firstVariant.url, {
              pageUrl: targetBase.pageUrl,
              signal: options.signal,
              urlPolicy: options.urlPolicy,
            });
            const childParsed = parseHlsManifest(childText, firstVariant.url);
            if (childParsed.encryption) {
              const assessment = detectProtectedMedia({
                hlsEncryptionMethod: childParsed.encryption.method,
              });
              if (assessment.blocked) {
                return {
                  ...targetBase,
                  protocol: "hls",
                  container: "hls",
                  protectionStatus: assessment.status,
                  protectionReason: assessment.reason,
                  validationStatus: "blocked",
                  capabilities: {
                    ...targetBase.capabilities,
                    canStreamDownload: false,
                    canRecordLive: false,
                    canPreview: false,
                    canDirectDownload: false,
                  },
                };
              }
            }
            if (childParsed.kind === "media") {
              isLive = childParsed.isLive;
              if (childParsed.totalDuration > 0) {
                duration = childParsed.totalDuration;
              }
            }
          } catch (err) {
            if (options.signal.aborted) throw err;
          }
        }
        return {
          ...targetBase,
          protocol: "hls",
          container: "hls",
          manifestUrl,
          variants: parsed.variants,
          audioTracks: parsed.audioTracks,
          isLive,
          validationStatus: "validated",
          evidence: refineAssetEvidence(targetBase, {
            identity: targetBase.evidence?.identity ?? {
              tabId: targetBase.tabId,
              frameId: targetBase.frameId ?? 0,
              origin: targetBase.origin,
              sourceKey: manifestUrl,
            },
            source: {
              url: manifestUrl,
              pageUrl: targetBase.pageUrl,
              bodyPrefix: text.slice(0, 512),
            },
            provenance: ["manifest"],
            httpFetchConfirmed: true,
            duration,
            isLive,
            validationStatus: "validated",
          }),
          metadata: {
            ...targetBase.metadata,
            container: "hls",
            validationScope: "manifest",
            ...(duration !== undefined ? { duration } : {}),
          },
          capabilities: {
            ...targetBase.capabilities,
            canStreamDownload: !isLive && parsed.variants.length > 0,
            canPreview: parsed.variants.length > 0,
            canRecordLive: isLive && parsed.variants.length > 0,
            canMux: parsed.variants.length > 0,
          },
        };
      }

      const isLive = parsed.isLive;
      const duration =
        parsed.totalDuration > 0
          ? parsed.totalDuration
          : targetBase.metadata.duration;
      return {
        ...targetBase,
        protocol: "hls",
        container: "hls",
        manifestUrl,
        isLive,
        validationStatus: "validated",
        evidence: refineAssetEvidence(targetBase, {
          identity: targetBase.evidence?.identity ?? {
            tabId: targetBase.tabId,
            frameId: targetBase.frameId ?? 0,
            origin: targetBase.origin,
            sourceKey: manifestUrl,
          },
          source: {
            url: manifestUrl,
            pageUrl: targetBase.pageUrl,
            bodyPrefix: text.slice(0, 512),
          },
          provenance: ["manifest"],
          httpFetchConfirmed: true,
          duration,
          isLive,
          validationStatus: "validated",
        }),
        metadata: {
          ...targetBase.metadata,
          validationScope: "manifest",
          ...(duration !== undefined ? { duration } : {}),
          ...(parsed.segmentFormat === "fmp4" ? { container: "mp4" } : {}),
        },
        capabilities: {
          ...targetBase.capabilities,
          canStreamDownload: !isLive && parsed.segments.length > 0,
          canRecordLive: isLive && parsed.segments.length > 0,
          canPreview: parsed.segments.length > 0,
          canMux: parsed.segments.length > 0,
        },
      };
    }

    const parsed = parseDashManifest(text, manifestUrl);
    if (parsed.contentProtectionSchemes.length > 0) {
      const assessment = detectProtectedMedia({
        dashContentProtectionSchemes: parsed.contentProtectionSchemes,
      });
      if (assessment.blocked) {
        return {
          ...targetBase,
          protocol: "dash",
          container: "dash",
          protectionStatus: assessment.status,
          protectionReason: assessment.reason,
          validationStatus: "blocked",
          evidence: refineAssetEvidence(targetBase, {
            identity: targetBase.evidence?.identity ?? {
              tabId: targetBase.tabId,
              frameId: targetBase.frameId ?? 0,
              origin: targetBase.origin,
              sourceKey: manifestUrl,
            },
            source: {
              url: manifestUrl,
              pageUrl: targetBase.pageUrl,
              dashContentProtectionSchemes: parsed.contentProtectionSchemes,
            },
            provenance: ["manifest"],
            httpFetchConfirmed: true,
            validationStatus: "blocked",
          }),
          capabilities: {
            ...targetBase.capabilities,
            canStreamDownload: false,
            canRecordLive: false,
            canPreview: false,
            canDirectDownload: false,
          },
        };
      }
    }

    const hasPlayableSegments = Object.values(parsed.segmentsByRepId).some(
      (rep) => rep.segments.length > 0,
    );
    const isLive = parsed.isLive;
    return {
      ...targetBase,
      protocol: "dash",
      container: "dash",
      manifestUrl,
      isLive,
      variants: parsed.variants,
      audioTracks: parsed.audioTracks,
      validationStatus: "validated",
      evidence: refineAssetEvidence(targetBase, {
        identity: targetBase.evidence?.identity ?? {
          tabId: targetBase.tabId,
          frameId: targetBase.frameId ?? 0,
          origin: targetBase.origin,
          sourceKey: manifestUrl,
        },
        source: {
          url: manifestUrl,
          pageUrl: targetBase.pageUrl,
          bodyPrefix: text.slice(0, 512),
        },
        provenance: ["manifest"],
        httpFetchConfirmed: true,
        duration: parsed.duration,
        isLive,
        validationStatus: "validated",
      }),
      metadata: {
        ...targetBase.metadata,
        container: "dash",
        validationScope: "manifest",
        ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}),
      },
      capabilities: {
        ...targetBase.capabilities,
        canStreamDownload: !isLive && hasPlayableSegments,
        canRecordLive: false,
        canPreview: !isLive && hasPlayableSegments,
        canMux: !isLive && hasPlayableSegments,
      },
    };
  }

  return targetBase;
}
