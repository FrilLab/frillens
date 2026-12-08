import type { Asset } from "../../../types/asset";
import type { MediaEvidence } from "../../../types/media-evidence";
import type {
  ManifestInspectionState,
  VideoAsset,
  VideoDownloadError,
  VideoOutputMode,
} from "../../../types/video";
import { mergeMediaEvidence } from "../discovery/evidence-merge";
import { detectManifestKind } from "../discovery/manifest-detector";
import { buildMediaEvidence } from "../discovery/media-evidence";
import { resolveObservedCandidatePrefix } from "../discovery/source-resolution";
import { computeMediaCapabilities } from "../inspection/format-detector";
import { containerFileExtension } from "../processing/codec-compat";
import { parseDashManifest } from "../protocols/dash/dash-parser";
import {
  type HlsTagDiagnostics,
  parseHlsManifest,
} from "../protocols/hls/hls-parser";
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

function isVideoDownloadError(err: unknown): err is VideoDownloadError {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    "messageKey" in err
  );
}

function normalizeManifestInspectionError(err: unknown): VideoDownloadError {
  if (isVideoDownloadError(err)) return err;
  const raw = err instanceof Error ? err.message : "";
  if (
    raw === "empty_manifest" ||
    raw === "missing_extm3u_header" ||
    raw === "missing_mpd_root" ||
    raw === "xml_entity_or_doctype_forbidden" ||
    raw.startsWith("unterminated_xml") ||
    raw.startsWith("expected_xml")
  ) {
    return createVideoError("INVALID_MANIFEST", raw);
  }
  if (
    raw === "manifest_size_exceeded" ||
    raw === "manifest_segment_limit_exceeded"
  ) {
    return createVideoError(
      "STORAGE_QUOTA_EXCEEDED",
      "manifest_budget_exceeded",
    );
  }
  return createVideoError(
    "NETWORK_ERROR",
    raw || "manifest_inspect_failed",
    true,
  );
}

function disabledCapabilities(base: VideoAsset): VideoAsset["capabilities"] {
  return {
    ...base.capabilities,
    canStreamDownload: false,
    canRecordLive: false,
    canPreview: false,
    canDirectDownload: false,
    canMux: false,
  };
}

function buildUnsupportedManifestAsset(
  targetBase: VideoAsset,
  params: {
    protocol: "hls" | "dash";
    manifestUrl: string;
    bodyPrefix: string;
    variants?: VideoAsset["variants"] | undefined;
    audioTracks?: VideoAsset["audioTracks"] | undefined;
    manifestInspection: ManifestInspectionState;
    protectionDependent?: boolean | undefined;
    httpStatus?: number | undefined;
  },
): VideoAsset {
  const isProtectedPolicy = Boolean(params.protectionDependent);
  const validationStatus = isProtectedPolicy ? "blocked" : "unsupported";
  return {
    ...targetBase,
    protocol: params.protocol,
    container: params.protocol,
    manifestUrl: params.manifestUrl,
    ...(params.variants ? { variants: params.variants } : {}),
    ...(params.audioTracks ? { audioTracks: params.audioTracks } : {}),
    validationStatus,
    manifestInspection: params.manifestInspection,
    evidence: refineAssetEvidence(targetBase, {
      identity: targetBase.evidence?.identity ?? {
        tabId: targetBase.tabId,
        frameId: targetBase.frameId ?? 0,
        origin: targetBase.origin,
        sourceKey: params.manifestUrl,
      },
      source: {
        url: params.manifestUrl,
        pageUrl: targetBase.pageUrl,
        bodyPrefix: params.bodyPrefix,
      },
      provenance: ["manifest"],
      httpFetchConfirmed: true,
      ...(params.httpStatus !== undefined
        ? { httpStatus: params.httpStatus }
        : {}),
      validationStatus,
    }),
    metadata: {
      ...targetBase.metadata,
      container: params.protocol,
      validationScope: "manifest",
    },
    capabilities: disabledCapabilities(targetBase),
  };
}

function checkHlsTagRestrictions(tagDiagnostics: HlsTagDiagnostics):
  | { restricted: false }
  | {
      restricted: true;
      protectionDependent: boolean;
      code: VideoDownloadError["code"];
      messageKey: string;
      reason: string;
    } {
  if (tagDiagnostics.protectionDependentTags.length > 0) {
    const err = createVideoError(
      "PROTECTED_MEDIA",
      `proprietary_protection_tags:${tagDiagnostics.protectionDependentTags[0]}`,
    );
    return {
      restricted: true,
      protectionDependent: true,
      code: err.code,
      messageKey: err.messageKey,
      reason: err.detail ?? "proprietary_protection_tags",
    };
  }
  if (tagDiagnostics.unsupportedFeatures.length > 0) {
    const err = createVideoError(
      "UNSUPPORTED_MANIFEST",
      `unsupported_hls_feature:${tagDiagnostics.unsupportedFeatures[0]}`,
    );
    return {
      restricted: true,
      protectionDependent: false,
      code: err.code,
      messageKey: err.messageKey,
      reason: err.detail ?? "unsupported_hls_feature",
    };
  }
  return { restricted: false };
}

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
  resolveElementId?: ((asset: Asset) => string | undefined) | undefined;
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
    ...(params.resolveElementId
      ? { resolveElementId: params.resolveElementId }
      : {}),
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

function manifestInitState(
  required: boolean,
  declared: boolean,
): Pick<
  ManifestInspectionState,
  | "initSegmentRequired"
  | "initSegmentDeclared"
  | "initSegmentValidated"
  | "initSegmentState"
> {
  if (!required) {
    return {
      initSegmentRequired: false,
      initSegmentDeclared: declared,
      initSegmentValidated: false,
      initSegmentState: declared ? "declared_unvalidated" : "not_required",
    };
  }
  return {
    initSegmentRequired: true,
    initSegmentDeclared: declared,
    initSegmentValidated: false,
    initSegmentState: declared ? "declared_unvalidated" : "required_missing",
  };
}

function cacheManifestText(
  cache: Map<string, string> | undefined,
  url: string,
  text: string,
): void {
  if (!cache) return;
  if (cache.size >= 32) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, text);
}

export async function inspectVideoAssetManifest(
  base: VideoAsset,
  options: {
    signal: AbortSignal;
    urlPolicy?: UrlPolicyOptions | undefined;
    selectedVariantId?: string | undefined;
    selectedAudioTrackId?: string | undefined;
    outputMode?: VideoOutputMode | undefined;
    allowPrefixResolution?: boolean | undefined;
    /** Scope-owned cache for non-live manifest text to avoid redundant re-fetches on track switch. */
    manifestTextCache?: Map<string, string> | undefined;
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

  const outputMode: VideoOutputMode = options.outputMode ?? "original";
  const requestedAudioTrackId =
    options.selectedAudioTrackId &&
    !["original", "video_only", "audio_only"].includes(
      options.selectedAudioTrackId,
    )
      ? options.selectedAudioTrackId
      : undefined;

  let targetBase = base;

  // For explicitly selected, already-observed HTTP(S) candidates with missing or
  // ambiguous/unvalidated metadata, run a bounded 64 KiB prefix check before deciding.
  const shouldProbePrefix =
    /^https?:/i.test(manifestUrl) &&
    (targetBase.protocol === "unknown" ||
      (Boolean(options.allowPrefixResolution) &&
        targetBase.protocol === "progressive" &&
        targetBase.validationStatus !== "validated"));

  if (shouldProbePrefix) {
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
        capabilities: disabledCapabilities(targetBase),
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
    const cachedRoot = options.manifestTextCache?.get(urlCheck.url.href);
    const text =
      cachedRoot ??
      (await fetchBoundedManifestText(urlCheck.url.href, {
        pageUrl: targetBase.pageUrl,
        signal: options.signal,
        urlPolicy: options.urlPolicy,
      }));
    // Verify actual manifest syntax from response body rather than trusting MIME alone.
    const detectedKind = detectManifestKind({ bodyPrefix: text });
    if (!detectedKind) {
      throw createVideoError(
        "INVALID_MANIFEST",
        "manifest_format_unrecognized",
      );
    }

    if (detectedKind === "hls") {
      let parsed: ReturnType<typeof parseHlsManifest>;
      try {
        parsed = parseHlsManifest(text, manifestUrl);
      } catch (err) {
        throw normalizeManifestInspectionError(err);
      }
      if (parsed.kind === "master" || !parsed.isLive) {
        cacheManifestText(options.manifestTextCache, urlCheck.url.href, text);
      }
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
            capabilities: disabledCapabilities(targetBase),
          };
        }
      }

      const rootTagCheck = checkHlsTagRestrictions(parsed.tagDiagnostics);
      if (rootTagCheck.restricted) {
        return buildUnsupportedManifestAsset(targetBase, {
          protocol: "hls",
          manifestUrl,
          bodyPrefix: text.slice(0, 512),
          variants: parsed.kind === "master" ? parsed.variants : undefined,
          audioTracks:
            parsed.kind === "master" ? parsed.audioTracks : undefined,
          protectionDependent: rootTagCheck.protectionDependent,
          manifestInspection: {
            masterParsed: parsed.kind === "master",
            mediaPlaylistParsed: parsed.kind === "media",
            selectedVariantInspected: false,
            audioRenditionInspected: false,
            ...manifestInitState(false, false),
            processingSupported: false,
            selectedOutputMode: outputMode,
            ...(requestedAudioTrackId
              ? { selectedAudioTrackId: requestedAudioTrackId }
              : {}),
            childFailureCode: rootTagCheck.code,
            childFailureMessageKey: rootTagCheck.messageKey,
            childFailureDetail: rootTagCheck.reason,
            childFailureRecoverable: false,
            unsupportedReason: rootTagCheck.reason,
            ...(parsed.tagDiagnostics.harmlessUnknownTags.length > 0
              ? {
                  harmlessUnknownTags:
                    parsed.tagDiagnostics.harmlessUnknownTags,
                }
              : {}),
            ...(parsed.tagDiagnostics.protectionDependentTags.length > 0
              ? {
                  protectionDependentTags:
                    parsed.tagDiagnostics.protectionDependentTags,
                }
              : {}),
          },
        });
      }

      if (parsed.kind === "master") {
        if (parsed.variants.length === 0) {
          return buildUnsupportedManifestAsset(targetBase, {
            protocol: "hls",
            manifestUrl,
            bodyPrefix: text.slice(0, 512),
            variants: [],
            audioTracks: parsed.audioTracks,
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: false,
              selectedVariantInspected: false,
              audioRenditionInspected: false,
              ...manifestInitState(false, false),
              processingSupported: false,
              selectedOutputMode: outputMode,
              childFailureCode: "INVALID_MANIFEST",
              childFailureMessageKey: "videoErrorInvalidManifest",
              childFailureDetail: "no_hls_variants",
              childFailureRecoverable: false,
            },
          });
        }

        // Never silently substitute a different quality when a specific variant was requested.
        const targetVariant = options.selectedVariantId
          ? parsed.variants.find((v) => v.id === options.selectedVariantId)
          : parsed.variants[0];

        if (!targetVariant) {
          const err = createVideoError(
            "QUALITY_UNAVAILABLE",
            "selected_hls_variant_missing",
          );
          return {
            ...targetBase,
            protocol: "hls",
            container: "hls",
            manifestUrl,
            variants: parsed.variants,
            audioTracks: parsed.audioTracks,
            validationStatus: "partially_validated",
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: false,
              selectedVariantInspected: false,
              audioRenditionInspected: false,
              ...manifestInitState(false, false),
              processingSupported: false,
              selectedVariantId: options.selectedVariantId,
              selectedOutputMode: outputMode,
              ...(requestedAudioTrackId
                ? { selectedAudioTrackId: requestedAudioTrackId }
                : {}),
              childFailureCode: err.code,
              childFailureMessageKey: err.messageKey,
              childFailureDetail: err.detail,
              childFailureRecoverable: true,
            },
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
              validationStatus: "partially_validated",
            }),
            metadata: {
              ...targetBase.metadata,
              container: "hls",
              validationScope: "manifest",
            },
            capabilities: disabledCapabilities(targetBase),
          };
        }

        let isLive = false;
        let duration = targetBase.metadata.duration;
        let childParsed: ReturnType<typeof parseHlsManifest>;

        try {
          const childPolicy = assertMediaDownloadAllowed(
            targetVariant.url,
            targetBase.protectionStatus,
            targetBase.pageUrl,
            options.urlPolicy,
          );
          if (!childPolicy.ok) throw childPolicy.error;
          const cachedChild = options.manifestTextCache?.get(
            childPolicy.url.href,
          );
          const childText =
            cachedChild ??
            (await fetchBoundedManifestText(childPolicy.url.href, {
              pageUrl: targetBase.pageUrl,
              signal: options.signal,
              urlPolicy: options.urlPolicy,
            }));
          childParsed = parseHlsManifest(childText, childPolicy.url.href);
          if (childParsed.kind === "media" && !childParsed.isLive) {
            cacheManifestText(
              options.manifestTextCache,
              childPolicy.url.href,
              childText,
            );
          }
        } catch (err) {
          if (options.signal.aborted) throw err;
          // Preserve parent master playlist metadata, report the real failure
          // category, and NEVER claim the child is verified or downloadable.
          const videoErr = normalizeManifestInspectionError(err);
          const childHttpStatus =
            videoErr.code === "PERMISSION_DENIED" ? 403 : undefined;
          return {
            ...targetBase,
            protocol: "hls",
            container: "hls",
            manifestUrl,
            variants: parsed.variants,
            audioTracks: parsed.audioTracks,
            validationStatus: "partially_validated",
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: false,
              selectedVariantInspected: false,
              audioRenditionInspected: false,
              ...manifestInitState(false, false),
              processingSupported: false,
              selectedVariantId: targetVariant.id,
              selectedOutputMode: outputMode,
              ...(requestedAudioTrackId
                ? { selectedAudioTrackId: requestedAudioTrackId }
                : {}),
              childFailureCode: videoErr.code,
              childFailureMessageKey: videoErr.messageKey,
              childFailureDetail: videoErr.detail,
              childFailureRecoverable:
                videoErr.recoverable ||
                videoErr.code === "NETWORK_ERROR" ||
                videoErr.code === "REQUEST_TIMEOUT" ||
                videoErr.code === "SOURCE_EXPIRED",
              ...(parsed.tagDiagnostics.harmlessUnknownTags.length > 0
                ? {
                    harmlessUnknownTags:
                      parsed.tagDiagnostics.harmlessUnknownTags,
                  }
                : {}),
            },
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
              ...(childHttpStatus !== undefined
                ? { httpStatus: childHttpStatus }
                : {}),
              validationStatus: "partially_validated",
            }),
            metadata: {
              ...targetBase.metadata,
              container: "hls",
              validationScope: "manifest",
            },
            capabilities: disabledCapabilities(targetBase),
          };
        }

        if (childParsed.encryption) {
          const assessment = detectProtectedMedia({
            hlsEncryptionMethod: childParsed.encryption.method,
          });
          if (assessment.blocked) {
            return {
              ...targetBase,
              protocol: "hls",
              container: "hls",
              manifestUrl,
              variants: parsed.variants,
              audioTracks: parsed.audioTracks,
              protectionStatus: assessment.status,
              protectionReason: assessment.reason,
              validationStatus: "blocked",
              manifestInspection: {
                masterParsed: true,
                mediaPlaylistParsed: childParsed.kind === "media",
                selectedVariantInspected: true,
                audioRenditionInspected: false,
                ...manifestInitState(false, false),
                processingSupported: false,
                selectedVariantId: targetVariant.id,
                selectedOutputMode: outputMode,
                ...(requestedAudioTrackId
                  ? { selectedAudioTrackId: requestedAudioTrackId }
                  : {}),
                childFailureCode: "PROTECTED_MEDIA",
                childFailureMessageKey: "videoErrorProtectedMedia",
                childFailureDetail: assessment.reason,
                childFailureRecoverable: false,
              },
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
                  hlsEncryptionMethod: childParsed.encryption.method,
                },
                provenance: ["manifest"],
                httpFetchConfirmed: true,
                validationStatus: "blocked",
              }),
              capabilities: disabledCapabilities(targetBase),
            };
          }
        }

        const childTagCheck = checkHlsTagRestrictions(
          childParsed.tagDiagnostics,
        );
        if (childTagCheck.restricted) {
          return buildUnsupportedManifestAsset(targetBase, {
            protocol: "hls",
            manifestUrl,
            bodyPrefix: text.slice(0, 512),
            variants: parsed.variants,
            audioTracks: parsed.audioTracks,
            protectionDependent: childTagCheck.protectionDependent,
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: childParsed.kind === "media",
              selectedVariantInspected: true,
              audioRenditionInspected: false,
              ...manifestInitState(false, false),
              processingSupported: false,
              selectedVariantId: targetVariant.id,
              selectedOutputMode: outputMode,
              ...(requestedAudioTrackId
                ? { selectedAudioTrackId: requestedAudioTrackId }
                : {}),
              childFailureCode: childTagCheck.code,
              childFailureMessageKey: childTagCheck.messageKey,
              childFailureDetail: childTagCheck.reason,
              childFailureRecoverable: false,
              unsupportedReason: childTagCheck.reason,
              ...(childParsed.tagDiagnostics.protectionDependentTags.length > 0
                ? {
                    protectionDependentTags:
                      childParsed.tagDiagnostics.protectionDependentTags,
                  }
                : {}),
            },
          });
        }

        if (childParsed.kind !== "media" || childParsed.segments.length === 0) {
          const detail =
            childParsed.kind !== "media"
              ? "expected_hls_media_playlist"
              : "empty_hls_playlist";
          const err = createVideoError("INVALID_MANIFEST", detail);
          return {
            ...targetBase,
            protocol: "hls",
            container: "hls",
            manifestUrl,
            variants: parsed.variants,
            audioTracks: parsed.audioTracks,
            validationStatus: "invalid",
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: childParsed.kind === "media",
              selectedVariantInspected: true,
              audioRenditionInspected: false,
              ...manifestInitState(false, false),
              processingSupported: false,
              selectedVariantId: targetVariant.id,
              selectedOutputMode: outputMode,
              ...(requestedAudioTrackId
                ? { selectedAudioTrackId: requestedAudioTrackId }
                : {}),
              childFailureCode: err.code,
              childFailureMessageKey: err.messageKey,
              childFailureDetail: err.detail,
              childFailureRecoverable: false,
            },
            metadata: {
              ...targetBase.metadata,
              container: "hls",
              validationScope: "manifest",
            },
            capabilities: disabledCapabilities(targetBase),
          };
        }

        isLive = childParsed.isLive;
        if (childParsed.totalDuration > 0) {
          duration = childParsed.totalDuration;
        }

        const videoInitRequired =
          childParsed.segmentFormat === "fmp4" || childParsed.hasInitSegment;
        const videoInitDeclared =
          childParsed.segments.length > 0 &&
          childParsed.segments.every((seg) => Boolean(seg.initSegmentUrl));

        // fMP4 media playlists MUST declare #EXT-X-MAP initialization info.
        if (videoInitRequired && !videoInitDeclared) {
          const err = createVideoError(
            "INVALID_MEDIA",
            "missing_hls_video_init",
          );
          return {
            ...targetBase,
            protocol: "hls",
            container: "hls",
            manifestUrl,
            variants: parsed.variants,
            audioTracks: parsed.audioTracks,
            isLive,
            validationStatus: "invalid",
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: true,
              selectedVariantInspected: true,
              audioRenditionInspected: false,
              ...manifestInitState(true, false),
              processingSupported: false,
              selectedVariantId: targetVariant.id,
              selectedOutputMode: outputMode,
              ...(requestedAudioTrackId
                ? { selectedAudioTrackId: requestedAudioTrackId }
                : {}),
              advisorySegmentFormat: childParsed.segmentFormat,
              childFailureCode: err.code,
              childFailureMessageKey: err.messageKey,
              childFailureDetail: err.detail,
              childFailureRecoverable: false,
            },
            metadata: {
              ...targetBase.metadata,
              container: "hls",
              validationScope: "manifest",
              ...(duration !== undefined ? { duration } : {}),
            },
            capabilities: disabledCapabilities(targetBase),
          };
        }

        // Resolve the actually selected audio rendition (never silently substitute another track).
        let audioRenditionInspected = false;
        let selectedAudioTrack: (typeof parsed.audioTracks)[number] | undefined;
        let audioInitRequired = false;
        let audioInitDeclared = false;
        const mergedAudioUnknownTags: string[] = [];

        if (outputMode === "video_only") {
          if (targetVariant.isAudioOnly) {
            const err = createVideoError(
              "UNSUPPORTED_CONTAINER",
              "video_only_on_audio_variant",
            );
            return buildUnsupportedManifestAsset(targetBase, {
              protocol: "hls",
              manifestUrl,
              bodyPrefix: text.slice(0, 512),
              variants: parsed.variants,
              audioTracks: parsed.audioTracks,
              manifestInspection: {
                masterParsed: true,
                mediaPlaylistParsed: true,
                selectedVariantInspected: true,
                audioRenditionInspected: false,
                ...manifestInitState(videoInitRequired, videoInitDeclared),
                processingSupported: false,
                selectedVariantId: targetVariant.id,
                selectedOutputMode: outputMode,
                advisorySegmentFormat: childParsed.segmentFormat,
                childFailureCode: err.code,
                childFailureMessageKey: err.messageKey,
                childFailureDetail: err.detail,
                childFailureRecoverable: false,
                unsupportedReason: err.detail,
              },
            });
          }
        } else {
          if (requestedAudioTrackId) {
            selectedAudioTrack = parsed.audioTracks.find(
              (t) =>
                t.id === requestedAudioTrackId &&
                t.groupId === targetVariant.audioGroupId,
            );
            if (!selectedAudioTrack) {
              const err = createVideoError(
                "QUALITY_UNAVAILABLE",
                "selected_hls_audio_unavailable",
              );
              return {
                ...targetBase,
                protocol: "hls",
                container: "hls",
                manifestUrl,
                variants: parsed.variants,
                audioTracks: parsed.audioTracks,
                isLive,
                validationStatus: "partially_validated",
                manifestInspection: {
                  masterParsed: true,
                  mediaPlaylistParsed: true,
                  selectedVariantInspected: true,
                  audioRenditionInspected: false,
                  ...manifestInitState(videoInitRequired, videoInitDeclared),
                  processingSupported: false,
                  selectedVariantId: targetVariant.id,
                  selectedAudioTrackId: requestedAudioTrackId,
                  selectedOutputMode: outputMode,
                  advisorySegmentFormat: childParsed.segmentFormat,
                  childFailureCode: err.code,
                  childFailureMessageKey: err.messageKey,
                  childFailureDetail: err.detail,
                  childFailureRecoverable: true,
                },
                metadata: {
                  ...targetBase.metadata,
                  container: "hls",
                  validationScope: "manifest",
                  ...(duration !== undefined ? { duration } : {}),
                },
                capabilities: disabledCapabilities(targetBase),
              };
            }
          } else if (targetVariant.audioGroupId) {
            selectedAudioTrack =
              parsed.audioTracks.find(
                (t) => t.groupId === targetVariant.audioGroupId && t.isDefault,
              ) ??
              parsed.audioTracks.find(
                (t) => t.groupId === targetVariant.audioGroupId,
              );
          }

          if (selectedAudioTrack?.url) {
            if (isLive) {
              const err = createVideoError(
                "UNSUPPORTED_CONTAINER",
                "separate_live_audio_rendition_unsupported",
              );
              return buildUnsupportedManifestAsset(targetBase, {
                protocol: "hls",
                manifestUrl,
                bodyPrefix: text.slice(0, 512),
                variants: parsed.variants,
                audioTracks: parsed.audioTracks,
                manifestInspection: {
                  masterParsed: true,
                  mediaPlaylistParsed: true,
                  selectedVariantInspected: true,
                  audioRenditionInspected: false,
                  ...manifestInitState(videoInitRequired, videoInitDeclared),
                  processingSupported: false,
                  selectedVariantId: targetVariant.id,
                  selectedAudioTrackId: selectedAudioTrack.id,
                  selectedOutputMode: outputMode,
                  advisorySegmentFormat: childParsed.segmentFormat,
                  childFailureCode: err.code,
                  childFailureMessageKey: err.messageKey,
                  childFailureDetail: err.detail,
                  childFailureRecoverable: false,
                  unsupportedReason: err.detail,
                },
              });
            }
            try {
              const audioPolicy = assertMediaDownloadAllowed(
                selectedAudioTrack.url,
                targetBase.protectionStatus,
                targetBase.pageUrl,
                options.urlPolicy,
              );
              if (!audioPolicy.ok) throw audioPolicy.error;
              const cachedAudio = options.manifestTextCache?.get(
                audioPolicy.url.href,
              );
              const audioText =
                cachedAudio ??
                (await fetchBoundedManifestText(audioPolicy.url.href, {
                  pageUrl: targetBase.pageUrl,
                  signal: options.signal,
                  urlPolicy: options.urlPolicy,
                }));
              const audioParsed = parseHlsManifest(
                audioText,
                audioPolicy.url.href,
              );
              if (audioParsed.kind === "media" && !audioParsed.isLive) {
                cacheManifestText(
                  options.manifestTextCache,
                  audioPolicy.url.href,
                  audioText,
                );
              }
              if (audioParsed.encryption) {
                const assessment = detectProtectedMedia({
                  hlsEncryptionMethod: audioParsed.encryption.method,
                });
                if (assessment.blocked) {
                  return {
                    ...targetBase,
                    protocol: "hls",
                    container: "hls",
                    manifestUrl,
                    variants: parsed.variants,
                    audioTracks: parsed.audioTracks,
                    protectionStatus: assessment.status,
                    protectionReason: assessment.reason,
                    validationStatus: "blocked",
                    manifestInspection: {
                      masterParsed: true,
                      mediaPlaylistParsed: true,
                      selectedVariantInspected: true,
                      audioRenditionInspected: true,
                      ...manifestInitState(
                        videoInitRequired,
                        videoInitDeclared,
                      ),
                      processingSupported: false,
                      selectedVariantId: targetVariant.id,
                      selectedAudioTrackId: selectedAudioTrack.id,
                      selectedOutputMode: outputMode,
                      childFailureCode: "PROTECTED_MEDIA",
                      childFailureMessageKey: "videoErrorProtectedMedia",
                      childFailureDetail: assessment.reason,
                      childFailureRecoverable: false,
                    },
                    capabilities: disabledCapabilities(targetBase),
                  };
                }
              }
              const audioTagCheck = checkHlsTagRestrictions(
                audioParsed.tagDiagnostics,
              );
              if (audioTagCheck.restricted) {
                return buildUnsupportedManifestAsset(targetBase, {
                  protocol: "hls",
                  manifestUrl,
                  bodyPrefix: text.slice(0, 512),
                  variants: parsed.variants,
                  audioTracks: parsed.audioTracks,
                  protectionDependent: audioTagCheck.protectionDependent,
                  manifestInspection: {
                    masterParsed: true,
                    mediaPlaylistParsed: true,
                    selectedVariantInspected: true,
                    audioRenditionInspected: true,
                    ...manifestInitState(videoInitRequired, videoInitDeclared),
                    processingSupported: false,
                    selectedVariantId: targetVariant.id,
                    selectedAudioTrackId: selectedAudioTrack.id,
                    selectedOutputMode: outputMode,
                    childFailureCode: audioTagCheck.code,
                    childFailureMessageKey: audioTagCheck.messageKey,
                    childFailureDetail: audioTagCheck.reason,
                    childFailureRecoverable: false,
                    unsupportedReason: audioTagCheck.reason,
                    ...(audioParsed.tagDiagnostics.protectionDependentTags
                      .length > 0
                      ? {
                          protectionDependentTags:
                            audioParsed.tagDiagnostics.protectionDependentTags,
                        }
                      : {}),
                  },
                });
              }
              if (
                audioParsed.kind !== "media" ||
                audioParsed.segments.length === 0
              ) {
                throw createVideoError(
                  "INVALID_MANIFEST",
                  "missing_hls_audio_segments",
                );
              }
              mergedAudioUnknownTags.push(
                ...audioParsed.tagDiagnostics.harmlessUnknownTags,
              );
              audioInitRequired =
                audioParsed.segmentFormat === "fmp4" ||
                audioParsed.hasInitSegment;
              audioInitDeclared =
                audioParsed.segments.length > 0 &&
                audioParsed.segments.every((seg) =>
                  Boolean(seg.initSegmentUrl),
                );
              if (
                childParsed.segmentFormat !== "fmp4" &&
                !childParsed.hasInitSegment
              ) {
                const err = createVideoError(
                  "UNSUPPORTED_CONTAINER",
                  "separate_ts_audio_rendition_unsupported",
                );
                return buildUnsupportedManifestAsset(targetBase, {
                  protocol: "hls",
                  manifestUrl,
                  bodyPrefix: text.slice(0, 512),
                  variants: parsed.variants,
                  audioTracks: parsed.audioTracks,
                  manifestInspection: {
                    masterParsed: true,
                    mediaPlaylistParsed: true,
                    selectedVariantInspected: true,
                    audioRenditionInspected: true,
                    ...manifestInitState(
                      videoInitRequired || audioInitRequired,
                      (!videoInitRequired || videoInitDeclared) &&
                        (!audioInitRequired || audioInitDeclared),
                    ),
                    processingSupported: false,
                    selectedVariantId: targetVariant.id,
                    selectedAudioTrackId: selectedAudioTrack.id,
                    selectedOutputMode: outputMode,
                    advisorySegmentFormat: childParsed.segmentFormat,
                    childFailureCode: err.code,
                    childFailureMessageKey: err.messageKey,
                    childFailureDetail: err.detail,
                    childFailureRecoverable: false,
                    unsupportedReason: err.detail,
                  },
                });
              }
              if (audioInitRequired && !audioInitDeclared) {
                throw createVideoError(
                  "INVALID_MEDIA",
                  "missing_hls_audio_init",
                );
              }
              audioRenditionInspected = true;
            } catch (err) {
              if (options.signal.aborted) throw err;
              const videoErr = normalizeManifestInspectionError(err);
              return {
                ...targetBase,
                protocol: "hls",
                container: "hls",
                manifestUrl,
                variants: parsed.variants,
                audioTracks: parsed.audioTracks,
                isLive,
                validationStatus: "partially_validated",
                manifestInspection: {
                  masterParsed: true,
                  mediaPlaylistParsed: true,
                  selectedVariantInspected: true,
                  audioRenditionInspected: false,
                  ...manifestInitState(
                    videoInitRequired || audioInitRequired,
                    videoInitDeclared &&
                      (!audioInitRequired || audioInitDeclared),
                  ),
                  processingSupported: false,
                  selectedVariantId: targetVariant.id,
                  selectedAudioTrackId: selectedAudioTrack.id,
                  selectedOutputMode: outputMode,
                  advisorySegmentFormat: childParsed.segmentFormat,
                  childFailureCode: videoErr.code,
                  childFailureMessageKey: videoErr.messageKey,
                  childFailureDetail: videoErr.detail,
                  childFailureRecoverable:
                    videoErr.recoverable ||
                    videoErr.code === "NETWORK_ERROR" ||
                    videoErr.code === "REQUEST_TIMEOUT" ||
                    videoErr.code === "SOURCE_EXPIRED",
                },
                metadata: {
                  ...targetBase.metadata,
                  container: "hls",
                  validationScope: "manifest",
                  ...(duration !== undefined ? { duration } : {}),
                },
                capabilities: disabledCapabilities(targetBase),
              };
            }
          }
        }

        const hasSeparateAudio = Boolean(selectedAudioTrack?.url);
        const isMuxedSinglePlaylistFmp4 =
          (childParsed.segmentFormat === "fmp4" ||
            childParsed.hasInitSegment) &&
          !hasSeparateAudio &&
          !targetVariant.isAudioOnly;

        if (outputMode === "audio_only" && isMuxedSinglePlaylistFmp4) {
          const err = createVideoError(
            "UNSUPPORTED_CONTAINER",
            "fmp4_track_extraction_requires_separate_track",
          );
          return buildUnsupportedManifestAsset(targetBase, {
            protocol: "hls",
            manifestUrl,
            bodyPrefix: text.slice(0, 512),
            variants: parsed.variants,
            audioTracks: parsed.audioTracks,
            manifestInspection: {
              masterParsed: true,
              mediaPlaylistParsed: true,
              selectedVariantInspected: true,
              audioRenditionInspected: false,
              ...manifestInitState(videoInitRequired, videoInitDeclared),
              processingSupported: false,
              selectedVariantId: targetVariant.id,
              selectedOutputMode: outputMode,
              advisorySegmentFormat: childParsed.segmentFormat,
              childFailureCode: err.code,
              childFailureMessageKey: err.messageKey,
              childFailureDetail: err.detail,
              childFailureRecoverable: false,
              unsupportedReason: err.detail,
            },
          });
        }

        const mergedUnknownTags = [
          ...new Set([
            ...parsed.tagDiagnostics.harmlessUnknownTags,
            ...childParsed.tagDiagnostics.harmlessUnknownTags,
            ...mergedAudioUnknownTags,
          ]),
        ];

        const needsInit =
          outputMode === "audio_only" && hasSeparateAudio
            ? audioInitRequired
            : outputMode === "video_only"
              ? videoInitRequired
              : videoInitRequired || audioInitRequired;
        const initDeclared =
          outputMode === "audio_only" && hasSeparateAudio
            ? audioInitDeclared
            : outputMode === "video_only"
              ? videoInitDeclared
              : (!videoInitRequired || videoInitDeclared) &&
                (!audioInitRequired || audioInitDeclared) &&
                (videoInitDeclared || audioInitDeclared);

        return {
          ...targetBase,
          protocol: "hls",
          container: "hls",
          manifestUrl,
          variants: parsed.variants,
          audioTracks: parsed.audioTracks,
          isLive,
          validationStatus: "validated",
          manifestInspection: {
            masterParsed: true,
            mediaPlaylistParsed: true,
            selectedVariantInspected: true,
            audioRenditionInspected:
              outputMode === "video_only"
                ? false
                : audioRenditionInspected || !hasSeparateAudio,
            ...manifestInitState(needsInit, initDeclared),
            processingSupported: true,
            selectedVariantId: targetVariant.id,
            ...(selectedAudioTrack
              ? { selectedAudioTrackId: selectedAudioTrack.id }
              : {}),
            selectedOutputMode: outputMode,
            advisorySegmentFormat: childParsed.segmentFormat,
            ...(mergedUnknownTags.length > 0
              ? { harmlessUnknownTags: mergedUnknownTags }
              : {}),
          },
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
            canExtractAudio: !isMuxedSinglePlaylistFmp4,
          },
        };
      }

      // Direct media playlist
      const isLive = parsed.isLive;
      const duration =
        parsed.totalDuration > 0
          ? parsed.totalDuration
          : targetBase.metadata.duration;

      if (parsed.segments.length === 0) {
        const err = createVideoError("INVALID_MANIFEST", "empty_hls_playlist");
        return {
          ...targetBase,
          protocol: "hls",
          container: "hls",
          manifestUrl,
          isLive,
          validationStatus: "invalid",
          manifestInspection: {
            masterParsed: false,
            mediaPlaylistParsed: true,
            selectedVariantInspected: true,
            audioRenditionInspected: false,
            ...manifestInitState(false, false),
            processingSupported: false,
            selectedOutputMode: outputMode,
            childFailureCode: err.code,
            childFailureMessageKey: err.messageKey,
            childFailureDetail: err.detail,
            childFailureRecoverable: false,
          },
          metadata: {
            ...targetBase.metadata,
            validationScope: "manifest",
          },
          capabilities: disabledCapabilities(targetBase),
        };
      }

      const directInitRequired =
        parsed.segmentFormat === "fmp4" || parsed.hasInitSegment;
      const directInitDeclared =
        parsed.segments.length > 0 &&
        parsed.segments.every((seg) => Boolean(seg.initSegmentUrl));

      if (directInitRequired && !directInitDeclared) {
        const err = createVideoError("INVALID_MEDIA", "missing_hls_video_init");
        return {
          ...targetBase,
          protocol: "hls",
          container: "hls",
          manifestUrl,
          isLive,
          validationStatus: "invalid",
          manifestInspection: {
            masterParsed: false,
            mediaPlaylistParsed: true,
            selectedVariantInspected: true,
            audioRenditionInspected: false,
            ...manifestInitState(true, false),
            processingSupported: false,
            selectedOutputMode: outputMode,
            advisorySegmentFormat: parsed.segmentFormat,
            childFailureCode: err.code,
            childFailureMessageKey: err.messageKey,
            childFailureDetail: err.detail,
            childFailureRecoverable: false,
          },
          metadata: {
            ...targetBase.metadata,
            validationScope: "manifest",
            ...(duration !== undefined ? { duration } : {}),
          },
          capabilities: disabledCapabilities(targetBase),
        };
      }

      if (requestedAudioTrackId && outputMode !== "video_only") {
        const err = createVideoError(
          "QUALITY_UNAVAILABLE",
          "selected_hls_audio_unavailable",
        );
        return {
          ...targetBase,
          protocol: "hls",
          container: "hls",
          manifestUrl,
          isLive,
          validationStatus: "partially_validated",
          manifestInspection: {
            masterParsed: false,
            mediaPlaylistParsed: true,
            selectedVariantInspected: true,
            audioRenditionInspected: false,
            ...manifestInitState(directInitRequired, directInitDeclared),
            processingSupported: false,
            selectedAudioTrackId: requestedAudioTrackId,
            selectedOutputMode: outputMode,
            advisorySegmentFormat: parsed.segmentFormat,
            childFailureCode: err.code,
            childFailureMessageKey: err.messageKey,
            childFailureDetail: err.detail,
            childFailureRecoverable: true,
          },
          metadata: {
            ...targetBase.metadata,
            validationScope: "manifest",
            ...(duration !== undefined ? { duration } : {}),
          },
          capabilities: disabledCapabilities(targetBase),
        };
      }

      const directIsFmp4 = directInitRequired || directInitDeclared;
      if (outputMode === "audio_only" && directIsFmp4) {
        const err = createVideoError(
          "UNSUPPORTED_CONTAINER",
          "fmp4_track_extraction_requires_separate_track",
        );
        return buildUnsupportedManifestAsset(targetBase, {
          protocol: "hls",
          manifestUrl,
          bodyPrefix: text.slice(0, 512),
          manifestInspection: {
            masterParsed: false,
            mediaPlaylistParsed: true,
            selectedVariantInspected: true,
            audioRenditionInspected: false,
            ...manifestInitState(directInitRequired, directInitDeclared),
            processingSupported: false,
            selectedOutputMode: outputMode,
            advisorySegmentFormat: parsed.segmentFormat,
            childFailureCode: err.code,
            childFailureMessageKey: err.messageKey,
            childFailureDetail: err.detail,
            childFailureRecoverable: false,
            unsupportedReason: err.detail,
          },
        });
      }

      return {
        ...targetBase,
        protocol: "hls",
        container: "hls",
        manifestUrl,
        isLive,
        validationStatus: "validated",
        manifestInspection: {
          masterParsed: false,
          mediaPlaylistParsed: true,
          selectedVariantInspected: true,
          audioRenditionInspected: outputMode !== "video_only",
          ...manifestInitState(directInitRequired, directInitDeclared),
          processingSupported: true,
          selectedOutputMode: outputMode,
          advisorySegmentFormat: parsed.segmentFormat,
          ...(parsed.tagDiagnostics.harmlessUnknownTags.length > 0
            ? {
                harmlessUnknownTags: parsed.tagDiagnostics.harmlessUnknownTags,
              }
            : {}),
        },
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
          canExtractAudio: !directIsFmp4,
        },
      };
    }

    let parsed: ReturnType<typeof parseDashManifest>;
    try {
      parsed = parseDashManifest(text, manifestUrl);
    } catch (err) {
      throw normalizeManifestInspectionError(err);
    }
    if (!parsed.isLive) {
      cacheManifestText(options.manifestTextCache, urlCheck.url.href, text);
    }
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
          capabilities: disabledCapabilities(targetBase),
        };
      }
    }

    const isLive = parsed.isLive;
    const targetVideoVariant =
      outputMode === "audio_only"
        ? undefined
        : options.selectedVariantId
          ? parsed.variants.find((v) => v.id === options.selectedVariantId)
          : parsed.variants[0];
    const targetAudioTrack =
      outputMode === "video_only"
        ? undefined
        : requestedAudioTrackId
          ? parsed.audioTracks.find((t) => t.id === requestedAudioTrackId)
          : parsed.audioTracks[0];

    if (
      (outputMode !== "audio_only" &&
        options.selectedVariantId &&
        !targetVideoVariant) ||
      (outputMode !== "video_only" &&
        requestedAudioTrackId &&
        !targetAudioTrack)
    ) {
      const err = createVideoError(
        "QUALITY_UNAVAILABLE",
        "selected_dash_track_unavailable",
      );
      return {
        ...targetBase,
        protocol: "dash",
        container: "dash",
        manifestUrl,
        isLive,
        variants: parsed.variants,
        audioTracks: parsed.audioTracks,
        validationStatus: "partially_validated",
        manifestInspection: {
          masterParsed: true,
          mediaPlaylistParsed: true,
          selectedVariantInspected: Boolean(targetVideoVariant),
          audioRenditionInspected: Boolean(targetAudioTrack),
          ...manifestInitState(true, false),
          processingSupported: false,
          ...(options.selectedVariantId
            ? { selectedVariantId: options.selectedVariantId }
            : {}),
          ...(requestedAudioTrackId
            ? { selectedAudioTrackId: requestedAudioTrackId }
            : {}),
          selectedOutputMode: outputMode,
          advisorySegmentFormat: "unknown",
          childFailureCode: err.code,
          childFailureMessageKey: err.messageKey,
          childFailureDetail: err.detail,
          childFailureRecoverable: true,
        },
        metadata: {
          ...targetBase.metadata,
          container: "dash",
          validationScope: "manifest",
          ...(parsed.duration !== undefined
            ? { duration: parsed.duration }
            : {}),
        },
        capabilities: disabledCapabilities(targetBase),
      };
    }

    const videoRep = targetVideoVariant?.representationId
      ? parsed.segmentsByRepId[targetVideoVariant.representationId]
      : undefined;
    const audioRep = targetAudioTrack?.representationId
      ? parsed.segmentsByRepId[targetAudioTrack.representationId]
      : undefined;

    const needsVideo =
      outputMode !== "audio_only" && Boolean(targetVideoVariant);
    const needsAudio = outputMode !== "video_only" && Boolean(targetAudioTrack);
    const hasAnySelectedTrack = needsVideo || needsAudio;
    const videoHasSegments = !needsVideo || Boolean(videoRep?.segments.length);
    const audioHasSegments = !needsAudio || Boolean(audioRep?.segments.length);
    const videoHasInit = !needsVideo || Boolean(videoRep?.initSegmentUrl);
    const audioHasInit = !needsAudio || Boolean(audioRep?.initSegmentUrl);

    const hasRequiredSegments =
      hasAnySelectedTrack && videoHasSegments && audioHasSegments;
    const hasRequiredInits =
      hasAnySelectedTrack && videoHasInit && audioHasInit;
    const hasPlayableSelection = hasRequiredSegments && hasRequiredInits;
    const missingInit = hasRequiredSegments && !hasRequiredInits;
    const unsupportedAudioOnly =
      outputMode === "audio_only" && parsed.audioTracks.length === 0;
    const dashValidationStatus =
      missingInit || !hasRequiredSegments || unsupportedAudioOnly
        ? ("invalid" as const)
        : ("validated" as const);
    return {
      ...targetBase,
      protocol: "dash",
      container: "dash",
      manifestUrl,
      isLive,
      variants: parsed.variants,
      audioTracks: parsed.audioTracks,
      validationStatus: dashValidationStatus,
      manifestInspection: {
        masterParsed: true,
        mediaPlaylistParsed: true,
        selectedVariantInspected: needsVideo
          ? Boolean(targetVideoVariant)
          : true,
        audioRenditionInspected: needsAudio ? Boolean(targetAudioTrack) : false,
        ...manifestInitState(hasAnySelectedTrack, hasRequiredInits),
        processingSupported: !isLive && hasPlayableSelection,
        ...(targetVideoVariant
          ? { selectedVariantId: targetVideoVariant.id }
          : {}),
        ...(targetAudioTrack
          ? { selectedAudioTrackId: targetAudioTrack.id }
          : {}),
        selectedOutputMode: outputMode,
        advisorySegmentFormat: hasPlayableSelection ? "fmp4" : "unknown",
        ...(missingInit
          ? {
              childFailureCode: "INVALID_MEDIA" as const,
              childFailureMessageKey: "videoErrorInvalidMedia",
              childFailureDetail: "missing_dash_init_segment",
              childFailureRecoverable: false,
            }
          : unsupportedAudioOnly
            ? {
                childFailureCode: "UNSUPPORTED_CONTAINER" as const,
                childFailureMessageKey: "videoErrorUnsupportedContainer",
                childFailureDetail: "missing_dash_audio_track",
                childFailureRecoverable: false,
              }
            : !hasRequiredSegments
              ? {
                  childFailureCode: "INVALID_MANIFEST" as const,
                  childFailureMessageKey: "videoErrorInvalidManifest",
                  childFailureDetail: "no_dash_segments",
                  childFailureRecoverable: false,
                }
              : {}),
      },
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
        validationStatus: dashValidationStatus,
      }),
      metadata: {
        ...targetBase.metadata,
        container: "dash",
        validationScope: "manifest",
        ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}),
      },
      capabilities: {
        ...targetBase.capabilities,
        canStreamDownload: !isLive && hasPlayableSelection,
        canRecordLive: false,
        canPreview: !isLive && hasPlayableSelection,
        canMux: !isLive && hasPlayableSelection,
        canExtractAudio: parsed.audioTracks.length > 0,
      },
    };
  }

  return targetBase;
}
