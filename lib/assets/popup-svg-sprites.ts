import type { Asset, AssetSource } from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import { hostPermissionPattern } from "../runtime/http-url";
import { assetTrust } from "./asset-trust";
import { classifyAssetMimeType } from "./classify";
import { createSvgPipelineFromBytes } from "./content";
import { MAX_DISCOVERY_ASSETS } from "./discovery-budget";
import { MAX_INLINE_TOTAL } from "./dom";
import { isPermissionEligibleFailure } from "./host-access";
import { MAX_ASSET_BYTES, sanitizeLeafFilename } from "./resource";
import { readDataImage } from "./resource-reader";
import {
  type PreparedSpriteDocument,
  prepareSpriteDocument,
  reconstructExternalSpriteConsumer,
} from "./svg/external-sprite";
import { collectInlineSvgGlobalIds, resolveInlineSvgs } from "./svg/resolver";
import {
  type SvgDependencyStatus,
  type SvgDiagnostic,
  type SvgExternalDependencyRef,
  type SvgHint,
  type SvgPipelineResult,
  SvgStageError,
} from "./svg/types";

export interface LocalDataCandidate {
  url: string;
  source: "dom" | "background";
  sources?: ("dom" | "background")[];
  dimensions?: { width: number; height: number };
  domContext?: AssetDomContext;
}

export interface DataRegistrationResult {
  asset: Asset;
  blob?: Blob;
  svg?: SvgPipelineResult;
}

/**
 * Decode, validate, and produce a canonical verified (or diagnostic) Asset
 * directly from an observed `data:` URL without redundant acquisition.
 */
export function buildLocalDataAsset(
  id: number,
  item: LocalDataCandidate,
): DataRegistrationResult | null {
  const sources: AssetSource[] = [
    ...new Set<AssetSource>(["data", ...(item.sources ?? [item.source])]),
  ];
  try {
    const { blob, svg, rasterInfo } = readDataImage(item.url);
    const classification = classifyAssetMimeType(blob.type);
    if (!classification) return null;
    const animated = rasterInfo?.animated;
    const category =
      animated === true
        ? "animation"
        : classification.category === "animation"
          ? "image"
          : classification.category;
    const dimensions =
      rasterInfo && rasterInfo.width > 0 && rasterInfo.height > 0
        ? { width: rasterInfo.width, height: rasterInfo.height }
        : item.dimensions;
    const status = svg ? svg.status : "ready";
    const isVerified = status === "ready" && !svg?.diagnostic;
    const asset: Asset = {
      ...classification,
      category,
      id,
      name: `data-${id}.${classification.format}`,
      size: blob.size,
      ...(dimensions ? { dimensions } : {}),
      ...(animated !== undefined ? { animated } : {}),
      readable: true,
      formatConfidence: "confirmed",
      ...(isVerified ? { validationStage: "payload_validated" as const } : {}),
      status,
      ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
      sources,
    };
    return {
      asset,
      blob,
      ...(svg ? { svg } : {}),
    };
  } catch (error) {
    // Retain genuine SVG security rejections as unsafe rather than dropping them;
    // skip unsupported non-image data URLs (e.g. data:text/html).
    if (
      error instanceof SvgStageError &&
      item.url.toLowerCase().startsWith("data:image/svg+xml") &&
      (error.diagnostic.stage === "security_validation" ||
        error.diagnostic.stage === "xml_parsing" ||
        error.diagnostic.status === "size_limit_exceeded")
    ) {
      return {
        asset: {
          id,
          format: "svg",
          category: "vector",
          name: `data-${id}.svg`,
          size: item.url.length,
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
          readable: false,
          status: error.diagnostic.status,
          diagnostic: error.diagnostic,
          sources,
        },
      };
    }
    return null;
  }
}

interface PendingExternalSvgConsumer {
  id: number;
  originalSource: string;
  hint: SvgHint;
  baseUri: string | undefined;
  documentUrl: string | null;
  refs: SvgExternalDependencyRef[];
  spriteUrls: string[];
}

export interface SpriteReadOutcome {
  blob?: Blob;
  svg?: SvgPipelineResult;
}

export interface PopupSvgSpriteContext {
  assets: Map<number, Asset>;
  sourceIdentities: Map<number, string>;
  readers: Map<number, () => Promise<{ blob: Blob; svg?: SvgPipelineResult }>>;
  svgPipelines: Map<number, SvgPipelineResult>;
  permissionOrigins: Map<number, string>;
  urls: Map<string, number>;
  observed: Set<string>;
  origin: string;
  external: boolean;
  documentUrl: string | null;
  baseUri: string;
  allocateId: () => number;
  setDiscoveryLimitReached: () => void;
  emitAssets: () => void;
  wakeScheduler: (ids?: number[]) => number[];
}

function consumerAssetName(
  id: number,
  refs: readonly SvgExternalDependencyRef[],
): string {
  const uniqueFragments = [...new Set(refs.map((ref) => ref.fragmentId))];
  if (uniqueFragments.length === 1 && uniqueFragments[0]) {
    const stem = sanitizeLeafFilename(uniqueFragments[0], `inline-${id}`);
    return stem.endsWith(".svg") ? stem : `${stem}.svg`;
  }
  return `inline-${id}.svg`;
}

export function createPopupSvgSpriteController(ctx: PopupSvgSpriteContext) {
  const inlineSeen = new Set<string>();
  const consumers = new Map<number, PendingExternalSvgConsumer>();
  const bySpriteUrl = new Map<string, Set<number>>();
  const spriteDocCache = new Map<
    number,
    {
      revision: number | undefined;
      source?: string;
      doc?: PreparedSpriteDocument;
      error?: SvgStageError;
    }
  >();
  const inFlightResolutions = new Map<number, Promise<void>>();
  const sameDocGlobalIds = new Map<string, Element | null>();
  let inlineBytes = 0;

  function linkSpriteUrl(spriteUrl: string, consumerId: number) {
    let set = bySpriteUrl.get(spriteUrl);
    if (!set) {
      set = new Set<number>();
      bySpriteUrl.set(spriteUrl, set);
    }
    set.add(consumerId);
  }

  function registerInlineSvgs(
    svgs: readonly string[],
    hints: readonly SvgHint[] = [],
    ambiguousIds: readonly string[] = [],
  ): boolean {
    // This index describes the current observed document snapshot. Rebuild it
    // before source deduplication so repeated polls are idempotent while real
    // duplicate IDs within the same snapshot remain ambiguous.
    sameDocGlobalIds.clear();
    for (const [id, el] of collectInlineSvgGlobalIds(svgs)) {
      sameDocGlobalIds.set(id, el);
    }
    for (const id of ambiguousIds) {
      if (/^[\w.-]{1,128}$/.test(id)) sameDocGlobalIds.set(id, null);
    }
    if (!svgs.length) return false;
    let changed = false;

    const resolvedSvgs = resolveInlineSvgs([...svgs], [...hints], {
      baseUri: ctx.baseUri,
      documentUrl: ctx.documentUrl,
      ambiguousIds,
    });

    for (const resolved of resolvedSvgs) {
      const {
        code,
        original,
        name,
        reconstructed,
        hasReconstructedAnimation,
        diagnostic: resolveDiagnostic,
        dependencyStatus,
        externalRefs,
        hint,
      } = resolved;

      const dedupKey = externalRefs?.length
        ? `ext:${JSON.stringify([
            code,
            hint?.baseUri ?? ctx.baseUri,
            hint?.color ?? "",
            hint?.fill ?? "",
            hint?.stroke ?? "",
            hint?.bounds ?? null,
            hint?.nodes ?? null,
          ])}`
        : code;

      if (inlineSeen.has(dedupKey)) continue;
      if (ctx.assets.size >= MAX_DISCOVERY_ASSETS) {
        ctx.setDiscoveryLimitReached();
        continue;
      }
      const size = new TextEncoder().encode(code).length;
      const retained =
        size + (original ? new TextEncoder().encode(original).length : 0);
      if (inlineBytes + retained > MAX_INLINE_TOTAL) break;

      if (externalRefs && externalRefs.length > 0) {
        inlineSeen.add(dedupKey);
        inlineBytes += retained;
        const id = ctx.allocateId();
        const spriteUrls = [
          ...new Set(externalRefs.map((ref) => ref.canonicalUrl)),
        ];
        const spriteSourceIds: number[] = [];
        let allObserved = true;
        let singleCrossOriginHost: string | null = null;
        let crossOriginHostCount = 0;

        for (const spriteUrl of spriteUrls) {
          const spriteId = ctx.urls.get(spriteUrl);
          if (spriteId === undefined || !ctx.observed.has(spriteUrl)) {
            allObserved = false;
          } else {
            spriteSourceIds.push(spriteId);
          }
          try {
            if (new URL(spriteUrl).origin !== ctx.origin && ctx.external) {
              const pattern = hostPermissionPattern(spriteUrl);
              if (pattern && pattern !== singleCrossOriginHost) {
                singleCrossOriginHost = pattern;
                crossOriginHostCount += 1;
              }
            }
          } catch {}
        }

        ctx.sourceIdentities.set(id, `inline-ext:${dedupKey}`);
        if (singleCrossOriginHost && crossOriginHostCount === 1) {
          ctx.permissionOrigins.set(id, singleCrossOriginHost);
        }

        const effectiveBaseUri = hint?.baseUri ?? ctx.baseUri;
        consumers.set(id, {
          id,
          originalSource: original ?? code,
          hint: hint ?? {},
          baseUri: effectiveBaseUri,
          documentUrl: ctx.documentUrl,
          refs: externalRefs,
          spriteUrls,
        });
        for (const spriteUrl of spriteUrls) {
          linkSpriteUrl(spriteUrl, id);
        }

        if (!allObserved) {
          ctx.assets.set(id, {
            id,
            format: "svg",
            category: "vector",
            name: name ?? consumerAssetName(id, externalRefs),
            svgOriginal: original ?? code,
            svgOriginalSafe: false,
            svgDependencyStatus: "source_unavailable",
            ...(spriteSourceIds.length
              ? { svgSpriteSourceIds: spriteSourceIds }
              : {}),
            size,
            readable: false,
            status: "source_unavailable",
            diagnostic: {
              stage: "reconstruction",
              status: "source_unavailable",
              reason: "sprite_source_unavailable",
            },
            sources: ["inline"],
          });
        } else {
          ctx.assets.set(id, {
            id,
            format: "svg",
            category: "vector",
            name: name ?? consumerAssetName(id, externalRefs),
            svgOriginal: original ?? code,
            svgOriginalSafe: false,
            svgDependencyStatus: "awaiting_dependency",
            svgSpriteSourceIds: spriteSourceIds,
            size,
            readable: false,
            sources: ["inline"],
          });
        }
        changed = true;
        continue;
      }

      if (resolveDiagnostic) {
        inlineSeen.add(dedupKey);
        inlineBytes += retained;
        const id = ctx.allocateId();
        ctx.sourceIdentities.set(id, `inline:${code}`);
        ctx.assets.set(id, {
          id,
          format: "svg",
          category: "vector",
          name: name ?? `inline-${id}.svg`,
          ...(original ? { svgOriginal: original } : {}),
          ...(dependencyStatus
            ? { svgDependencyStatus: dependencyStatus }
            : {}),
          ...(dependencyStatus ? { svgOriginalSafe: false as const } : {}),
          size,
          readable: false,
          status: resolveDiagnostic.status,
          diagnostic: resolveDiagnostic,
          sources: ["inline"],
        });
        changed = true;
        continue;
      }

      let pipeline: SvgPipelineResult | undefined;
      let failureDiag: SvgDiagnostic | undefined;
      try {
        pipeline = createSvgPipelineFromBytes(
          new TextEncoder().encode(code),
          MAX_ASSET_BYTES,
        );
        if (original) {
          pipeline = {
            ...pipeline,
            originalSource: original,
            reconstructedSource: code,
            hasReconstructedAnimation: Boolean(hasReconstructedAnimation),
          };
        }
      } catch (error) {
        if (error instanceof SvgStageError) {
          failureDiag = error.diagnostic;
        } else {
          failureDiag = {
            stage: "security_validation",
            status: "export_restricted",
            reason: "svg_pipeline_failed",
          };
        }
      }

      inlineSeen.add(dedupKey);
      inlineBytes += retained;
      const id = ctx.allocateId();
      ctx.sourceIdentities.set(id, `inline:${code}`);
      if (!pipeline) {
        ctx.assets.set(id, {
          id,
          format: "svg",
          category: "vector",
          name: name ?? `inline-${id}.svg`,
          ...(original ? { svgOriginal: original } : {}),
          size,
          readable: false,
          status: failureDiag?.status ?? "invalid_svg",
          ...(failureDiag ? { diagnostic: failureDiag } : {}),
          sources: ["inline"],
        });
        changed = true;
        continue;
      }

      const isVerified = pipeline.status === "ready" && !pipeline.diagnostic;
      ctx.svgPipelines.set(id, pipeline);
      ctx.assets.set(id, {
        id,
        format: "svg",
        category: "vector",
        name: name ?? `inline-${id}.svg`,
        ...(original ? { svgOriginal: original } : {}),
        ...(reconstructed ? { svgReconstructed: code } : {}),
        ...(hasReconstructedAnimation
          ? { svgAnimationReconstructed: true }
          : {}),
        size,
        readable: true,
        formatConfidence: "confirmed",
        ...(isVerified
          ? { validationStage: "payload_validated" as const }
          : {}),
        status: pipeline.status,
        ...(pipeline.diagnostic ? { diagnostic: pipeline.diagnostic } : {}),
        sources: ["inline"],
      });
      const capturedPipeline = pipeline;
      ctx.readers.set(id, () =>
        Promise.resolve({
          blob: capturedPipeline.previewBlob,
          svg: capturedPipeline,
        }),
      );
      changed = true;
    }

    return changed;
  }

  function isPendingConsumer(id: number): boolean {
    const consumer = consumers.get(id);
    if (!consumer) return false;
    const asset = ctx.assets.get(id);
    if (!asset) return false;
    return (
      asset.svgDependencyStatus === "awaiting_dependency" &&
      asset.status === undefined &&
      !inFlightResolutions.has(id)
    );
  }

  function updateConsumerFailure(
    consumerId: number,
    dependencyStatus: SvgDependencyStatus,
    diagnostic: SvgDiagnostic,
    permissionPattern?: string,
  ) {
    const current = ctx.assets.get(consumerId);
    if (!current) return;
    if (permissionPattern) {
      ctx.permissionOrigins.set(consumerId, permissionPattern);
    }
    ctx.assets.set(consumerId, {
      ...current,
      readable: false,
      svgOriginalSafe: false,
      svgDependencyStatus: dependencyStatus,
      status: diagnostic.status,
      diagnostic,
    });
    ctx.emitAssets();
  }

  function mapSpriteFailure(
    spriteAsset: Asset | undefined,
    error: unknown,
    spriteId: number,
  ): {
    dependencyStatus: SvgDependencyStatus;
    diagnostic: SvgDiagnostic;
    permissionPattern?: string;
  } {
    const pattern = ctx.permissionOrigins.get(spriteId);
    const diag =
      error instanceof SvgStageError
        ? error.diagnostic
        : spriteAsset?.diagnostic;
    const spriteForCheck: Asset | undefined = spriteAsset
      ? diag && !spriteAsset.diagnostic
        ? { ...spriteAsset, status: diag.status, diagnostic: diag }
        : spriteAsset
      : undefined;

    if (
      spriteForCheck &&
      pattern &&
      (spriteForCheck.acquisitionState === "permission_required" ||
        spriteForCheck.acquisitionState === "permission_denied" ||
        spriteForCheck.acquisitionState === "permission_revoked" ||
        isPermissionEligibleFailure(spriteForCheck, pattern))
    ) {
      return {
        dependencyStatus: "permission_required",
        diagnostic: {
          stage: "permission_check",
          status: "source_unavailable",
          reason:
            diag?.reason === "permission_revoked"
              ? "permission_revoked"
              : "sprite_permission_required",
        },
        permissionPattern: pattern,
      };
    }

    if (
      (spriteForCheck && assetTrust(spriteForCheck) === "unsafe") ||
      diag?.stage === "security_validation" ||
      diag?.stage === "sanitization" ||
      diag?.reason === "signature_mismatch" ||
      diag?.reason === "unexpected_mime" ||
      diag?.reason === "unsupported_mime"
    ) {
      return {
        dependencyStatus: "unsafe_payload",
        diagnostic: {
          stage: "security_validation",
          status: "export_restricted",
          reason: diag?.reason ?? "unsafe_sprite_source",
        },
      };
    }

    if (
      diag?.status === "size_limit_exceeded" ||
      spriteAsset?.status === "size_limit_exceeded"
    ) {
      return {
        dependencyStatus: "resource_budget_exceeded",
        diagnostic: {
          stage: "reconstruction",
          status: "size_limit_exceeded",
          reason: "resource_budget_exceeded",
        },
      };
    }

    if (
      diag?.status === "invalid_svg" ||
      spriteAsset?.status === "invalid_svg"
    ) {
      return {
        dependencyStatus: "invalid_svg",
        diagnostic: {
          stage: "xml_parsing",
          status: "invalid_svg",
          reason: diag?.reason ?? "invalid_sprite_source",
        },
      };
    }

    return {
      dependencyStatus: "source_unavailable",
      diagnostic: {
        stage: "reconstruction",
        status: "source_unavailable",
        reason: "sprite_source_unavailable",
      },
    };
  }

  async function resolveConsumer(
    consumerId: number,
    acquireSprite: (spriteAsset: Asset) => Promise<SpriteReadOutcome>,
    isCurrent: () => boolean,
  ): Promise<void> {
    const existing = inFlightResolutions.get(consumerId);
    if (existing) return existing;

    const consumer = consumers.get(consumerId);
    const initialAsset = ctx.assets.get(consumerId);
    if (!consumer || !initialAsset) return;

    const work = (async () => {
      const latestBefore = ctx.assets.get(consumerId);
      if (!latestBefore || !isCurrent()) return;
      ctx.assets.set(consumerId, { ...latestBefore, status: "loading" });
      ctx.emitAssets();

      const preparedSprites = new Map<string, PreparedSpriteDocument>();
      const spriteIds: number[] = [];

      for (const spriteUrl of consumer.spriteUrls) {
        if (!isCurrent()) return;
        const spriteId = ctx.urls.get(spriteUrl);
        if (spriteId === undefined || !ctx.observed.has(spriteUrl)) {
          updateConsumerFailure(consumerId, "source_unavailable", {
            stage: "reconstruction",
            status: "source_unavailable",
            reason: "sprite_source_unavailable",
          });
          return;
        }
        spriteIds.push(spriteId);
        const spriteAsset = ctx.assets.get(spriteId);
        if (!spriteAsset) {
          updateConsumerFailure(consumerId, "source_unavailable", {
            stage: "reconstruction",
            status: "source_unavailable",
            reason: "sprite_source_unavailable",
          });
          return;
        }

        let readOutcome: SpriteReadOutcome;
        try {
          readOutcome = await acquireSprite(spriteAsset);
        } catch (error) {
          if (!isCurrent()) return;
          const failure = mapSpriteFailure(
            ctx.assets.get(spriteId),
            error,
            spriteId,
          );
          updateConsumerFailure(
            consumerId,
            failure.dependencyStatus,
            failure.diagnostic,
            failure.permissionPattern,
          );
          return;
        }

        if (!isCurrent()) return;
        const settledSprite = ctx.assets.get(spriteId);
        if (
          !settledSprite ||
          assetTrust(settledSprite) === "unsafe" ||
          readOutcome.svg?.diagnostic?.stage === "sanitization"
        ) {
          const failure = mapSpriteFailure(settledSprite, undefined, spriteId);
          updateConsumerFailure(
            consumerId,
            failure.dependencyStatus,
            failure.diagnostic,
            failure.permissionPattern,
          );
          return;
        }

        const cachedDoc = spriteDocCache.get(spriteId);
        if (cachedDoc && cachedDoc.revision === settledSprite.revision) {
          if (cachedDoc.doc) {
            preparedSprites.set(spriteUrl, cachedDoc.doc);
            continue;
          }
          if (cachedDoc.error) {
            const failure = mapSpriteFailure(
              settledSprite,
              cachedDoc.error,
              spriteId,
            );
            updateConsumerFailure(
              consumerId,
              failure.dependencyStatus,
              failure.diagnostic,
              failure.permissionPattern,
            );
            return;
          }
        }

        const spriteText =
          readOutcome.svg?.originalSource ??
          (readOutcome.blob?.type === "image/svg+xml"
            ? await readOutcome.blob.text()
            : null);
        if (!isCurrent()) return;
        if (!spriteText) {
          updateConsumerFailure(consumerId, "invalid_svg", {
            stage: "xml_parsing",
            status: "invalid_svg",
            reason: "invalid_sprite_source",
          });
          return;
        }

        try {
          const prepared = prepareSpriteDocument(spriteUrl, spriteText);
          spriteDocCache.set(spriteId, {
            revision: settledSprite.revision,
            source: spriteText,
            doc: prepared,
          });
          preparedSprites.set(spriteUrl, prepared);
        } catch (error) {
          const stageError =
            error instanceof SvgStageError
              ? error
              : new SvgStageError(
                  "invalid_svg",
                  "xml_parsing",
                  "invalid_svg",
                  "invalid_sprite_source",
                );
          spriteDocCache.set(spriteId, {
            revision: settledSprite.revision,
            source: spriteText,
            error: stageError,
          });
          const failure = mapSpriteFailure(settledSprite, stageError, spriteId);
          updateConsumerFailure(
            consumerId,
            failure.dependencyStatus,
            failure.diagnostic,
            failure.permissionPattern,
          );
          return;
        }
      }

      if (!isCurrent()) return;
      const reconstructed = reconstructExternalSpriteConsumer({
        source: consumer.originalSource,
        hint: consumer.hint,
        baseUri: consumer.baseUri,
        documentUrl: consumer.documentUrl,
        sameDocIds: sameDocGlobalIds,
        sprites: preparedSprites,
      });

      if (!isCurrent()) return;
      if (!reconstructed.ok) {
        updateConsumerFailure(
          consumerId,
          reconstructed.dependencyStatus,
          reconstructed.diagnostic,
        );
        return;
      }

      const current = ctx.assets.get(consumerId);
      if (!current) return;
      const { diagnostic: _oldDiag, ...base } = current;
      const pipeline = reconstructed.pipeline;
      ctx.svgPipelines.set(consumerId, pipeline);
      ctx.readers.set(consumerId, () =>
        Promise.resolve({ blob: pipeline.previewBlob, svg: pipeline }),
      );
      ctx.assets.set(consumerId, {
        ...base,
        size: pipeline.previewBlob.size,
        readable: true,
        formatConfidence: "confirmed",
        validationStage: "payload_validated",
        status: "ready",
        svgOriginal: reconstructed.original,
        svgReconstructed: reconstructed.code,
        svgOriginalSafe: false,
        svgDependencyStatus: "resolved",
        svgSpriteSourceIds: spriteIds,
        ...(reconstructed.hasReconstructedAnimation
          ? { svgAnimationReconstructed: true }
          : {}),
      });
      ctx.emitAssets();
    })().finally(() => {
      if (inFlightResolutions.get(consumerId) === work) {
        inFlightResolutions.delete(consumerId);
      }
    });

    inFlightResolutions.set(consumerId, work);
    return work;
  }

  function onSpriteSettled(spriteUrl: string, spriteId: number) {
    spriteDocCache.delete(spriteId);
    const dependents = bySpriteUrl.get(spriteUrl);
    if (!dependents || dependents.size === 0) return;
    const toRequeue: number[] = [];
    for (const consumerId of dependents) {
      if (inFlightResolutions.has(consumerId)) continue;
      const asset = ctx.assets.get(consumerId);
      if (!asset || assetTrust(asset) === "verified") continue;
      if (
        asset.svgDependencyStatus === "permission_required" ||
        asset.svgDependencyStatus === "source_unavailable" ||
        asset.svgDependencyStatus === "awaiting_dependency"
      ) {
        toRequeue.push(consumerId);
      }
    }
    if (toRequeue.length === 0) return;
    const admitted = new Set(ctx.wakeScheduler(toRequeue));
    let changed = false;
    for (const consumerId of admitted) {
      const asset = ctx.assets.get(consumerId);
      if (!asset || assetTrust(asset) === "verified") continue;
      const {
        status: _status,
        diagnostic: _diag,
        acquisitionState: _acq,
        ...rest
      } = asset;
      ctx.assets.set(consumerId, {
        ...rest,
        svgDependencyStatus: "awaiting_dependency",
        revision: (asset.revision ?? 0) + 1,
      });
      changed = true;
    }
    if (changed) ctx.emitAssets();
  }

  function isSpriteUrl(url: string): boolean {
    return bySpriteUrl.has(url);
  }

  function clear() {
    inlineSeen.clear();
    consumers.clear();
    bySpriteUrl.clear();
    spriteDocCache.clear();
    inFlightResolutions.clear();
    sameDocGlobalIds.clear();
    inlineBytes = 0;
  }

  return {
    registerInlineSvgs,
    isPendingConsumer,
    resolveConsumer,
    onSpriteSettled,
    isSpriteUrl,
    clear,
  };
}
