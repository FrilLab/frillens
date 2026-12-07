import type { Asset } from "../../../types/asset";
import type { VideoAsset } from "../../../types/video";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import { parseHlsManifest } from "../protocols/hls/hls-parser";
import { fetchBoundedManifestText } from "../protocols/manifest-fetcher";
import {
  assertMediaDownloadAllowed,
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
  return Boolean(
    asset.mediaStatus === "stream_manifest" ||
      asset.mediaStatus === "protected" ||
      asset.format === "hls" ||
      asset.format === "dash" ||
      asset.readable,
  );
}

export function buildBaseVideoAsset(params: {
  asset: Asset;
  allAssets: readonly Asset[];
  tabId: number;
  pageUrl?: string | undefined;
  origin?: string | undefined;
  resolveSourceUrl: (asset: Asset) => string | undefined;
}): VideoAsset | null {
  const grouped = buildVideoAssetsFromFrilLensAssets({
    assets: params.allAssets,
    tabId: params.tabId,
    ...(params.pageUrl ? { pageUrl: params.pageUrl } : {}),
    ...(params.origin ? { origin: params.origin } : {}),
    resolveSourceUrl: params.resolveSourceUrl,
  });
  const matched = grouped.find((entry) =>
    entry.linkedAssetIds.includes(params.asset.id),
  );
  if (matched) return matched;

  const single = buildVideoAssetsFromFrilLensAssets({
    assets: [params.asset],
    tabId: params.tabId,
    ...(params.pageUrl ? { pageUrl: params.pageUrl } : {}),
    ...(params.origin ? { origin: params.origin } : {}),
    resolveSourceUrl: params.resolveSourceUrl,
  });
  return single[0] ?? null;
}

export async function inspectVideoAssetManifest(
  base: VideoAsset,
  options: {
    signal: AbortSignal;
    urlPolicy?: UrlPolicyOptions | undefined;
  },
): Promise<VideoAsset> {
  if (base.protectionStatus !== "none") return base;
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

  if (base.protocol === "hls") {
    const text = await fetchBoundedManifestText(manifestUrl, {
      pageUrl: base.pageUrl,
      signal: options.signal,
      urlPolicy: options.urlPolicy,
    });
    const parsed = parseHlsManifest(text, manifestUrl);
    if (parsed.encryption) {
      const assessment = detectProtectedMedia({
        hlsEncryptionMethod: parsed.encryption.method,
      });
      if (assessment.blocked) {
        return {
          ...base,
          protectionStatus: assessment.status,
          capabilities: {
            ...base.capabilities,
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
      let duration = base.metadata.duration;
      const firstVariant = parsed.variants[0];
      if (firstVariant) {
        try {
          const childText = await fetchBoundedManifestText(firstVariant.url, {
            pageUrl: base.pageUrl,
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
                ...base,
                protectionStatus: assessment.status,
                capabilities: {
                  ...base.capabilities,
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
        ...base,
        variants: parsed.variants,
        audioTracks: parsed.audioTracks,
        isLive,
        metadata: {
          ...base.metadata,
          ...(duration !== undefined ? { duration } : {}),
        },
        capabilities: {
          ...base.capabilities,
          canStreamDownload: !isLive && parsed.variants.length > 0,
          canPreview: parsed.variants.length > 0,
          canRecordLive: isLive && parsed.variants.length > 0,
          canMux: parsed.variants.length > 0,
        },
      };
    }

    const isLive = parsed.isLive;
    const duration =
      parsed.totalDuration > 0 ? parsed.totalDuration : base.metadata.duration;
    return {
      ...base,
      isLive,
      metadata: {
        ...base.metadata,
        ...(duration !== undefined ? { duration } : {}),
        ...(parsed.segmentFormat === "fmp4" ? { container: "mp4" } : {}),
      },
      capabilities: {
        ...base.capabilities,
        canStreamDownload: !isLive && parsed.segments.length > 0,
        canRecordLive: isLive && parsed.segments.length > 0,
        canPreview: parsed.segments.length > 0,
        canMux: parsed.segments.length > 0,
      },
    };
  }

  if (base.protocol === "dash") {
    const text = await fetchBoundedManifestText(manifestUrl, {
      pageUrl: base.pageUrl,
      signal: options.signal,
      urlPolicy: options.urlPolicy,
    });
    const parsed = parseDashManifest(text, manifestUrl);
    if (parsed.contentProtectionSchemes.length > 0) {
      const assessment = detectProtectedMedia({
        dashContentProtectionSchemes: parsed.contentProtectionSchemes,
      });
      if (assessment.blocked) {
        return {
          ...base,
          protectionStatus: assessment.status,
          capabilities: {
            ...base.capabilities,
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
      ...base,
      isLive,
      variants: parsed.variants,
      audioTracks: parsed.audioTracks,
      metadata: {
        ...base.metadata,
        ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}),
      },
      capabilities: {
        ...base.capabilities,
        canStreamDownload: !isLive && hasPlayableSegments,
        canRecordLive: false,
        canPreview: !isLive && hasPlayableSegments,
        canMux: !isLive && hasPlayableSegments,
      },
    };
  }

  return base;
}
