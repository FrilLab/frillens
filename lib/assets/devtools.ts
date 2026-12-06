import type {
  AcquisitionAttempt,
  Asset,
  AssetFormat,
  AssetSource,
} from "../../types/asset";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import type { AssetDomContext } from "../../types/semantic";
import {
  type BudgetSnapshot,
  createAssetSessionBudget,
} from "../runtime/budget";
import { hostPermissionPattern } from "../runtime/http-url";
import { createOperationScope } from "../runtime/session";
import { assetWorker } from "../workers/client";
import { isAdvancedAsset } from "./advanced-format";
import { base64Bytes } from "./base64";
import { inspectExtendedBytes } from "./binary-inspection";
import { readLocalBlob } from "./blob-reader";
import { classifyAssetMimeType } from "./classify";
import {
  createAssetBlob,
  createSvgPipeline,
  createSvgPipelineFromBytes,
  decodeAssetBytes,
  sniffImageFormat,
} from "./content";
import { parseRasterDimensions, type RasterHeaderInfo } from "./dimensions";
import {
  DEVTOOLS_DOM_SCAN,
  hasHttpAssetEvidence,
  htmlDocumentUrl,
  isExternalSinglePixel,
  MAX_INLINE_TOTAL,
  parseDomSnapshot,
  parseSuppressedImageUrls,
} from "./dom";
import { exportName } from "./export";
import { extendedFormat } from "./extended-formats";
import { inspectFontBlob, isFontFormat } from "./font";
import { isLocalBlobUrl, MAX_LOCAL_TOTAL } from "./local";
import { isMediaCategory, isMediaFile } from "./media";
import { validatedMediaBlob } from "./media-processing";
import { type AssetSourceDetails, assetSourceDetails } from "./metadata";
import {
  createModelBlob,
  type DependencyResolver,
  type ExtractedModelTextureFile,
  extractEmbeddedModelTextures,
  inspectModel,
  isModelFormat,
  resolveInspectedModel,
  sniffModelFormat,
} from "./model";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
  requestImageDownload,
} from "./native-download";
import { type BuiltModelPackage, buildModelPackageZip } from "./package";
import {
  findRecordedResource,
  readRecordedBody,
  readRecordedImage,
  responseUnavailable,
} from "./recorded-resource";
import {
  assetFilename,
  canReadAsset,
  isNonAssetMime,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_MEDIA_BYTES,
  MAX_MODEL_BYTES,
  MAX_SESSION_MS,
  maxBytesForFormat,
  type NetworkBinaryBuffer,
  type NetworkImage,
  networkAmbiguousCandidate,
  networkBinaryBufferCandidate,
  networkImage,
  networkNonAsset,
} from "./resource";
import {
  describeRead,
  hasHostPermission,
  readAuthorizedImage,
  readDataImage,
} from "./resource-reader";
import { classifyAssetsSemantically } from "./semantic-classify";
import { isRasterFormat } from "./signatures";
import { resolveInlineSvgs } from "./svg/resolver";
import {
  type SvgDiagnostic,
  type SvgPipelineResult,
  SvgStageError,
} from "./svg/types";
import {
  createTextureBlob,
  inspectTexture,
  isTextureFormat,
  sniffTextureFormat,
} from "./texture";

type ReadImage = NonNullable<ReturnType<typeof networkImage>>["read"];

export interface InspectionSession {
  start: () => void;
  stop: () => void;
  dispose: () => void;
  scan: () => void;
  reload: () => void;
  previewSource: (asset: Asset) => string | null;
  sourceDetails: (asset: Asset) => AssetSourceDetails | null;
  reportDimensions: (id: number, width: number, height: number) => void;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  read: (asset: Asset, allowAuthorized?: boolean) => Promise<Blob>;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  modelDetails: (
    asset: Asset,
    blob: Blob,
    signal?: AbortSignal,
  ) => Promise<ModelDetails>;
  modelRenderSource?: (
    asset: Asset,
    blob: Blob,
    signal: AbortSignal,
  ) => Promise<Blob>;
  modelPackage?: (asset: Asset, blob: Blob) => Promise<BuiltModelPackage>;
  extractModelTextures?: (
    asset: Asset,
    blob: Blob,
  ) => Promise<ExtractedModelTextureFile[]>;
  textureDetails: (
    asset: Asset,
    blob: Blob,
    signal?: AbortSignal,
  ) => Promise<TextureMetadata>;
  budgetSnapshot?: () => BudgetSnapshot;
}

export function createInspectionSession(
  onAssets: (assets: Asset[]) => void,
  onActive: (active: boolean) => void,
): InspectionSession {
  let active = false;
  let timeOrigin: number | null = null;
  let lastTimeOrigin: number | null = null;
  let documentOrigin: string | null = null;
  let sessionDeadline = 0;
  let nextId = 0;
  let scanning = false;
  let inlineBytes = 0;
  let localBytes = 0;
  let localQueue: Promise<unknown> = Promise.resolve();
  let activeScanOp: ReturnType<typeof scope.begin> | null = null;

  const scope = createOperationScope();
  const budget = createAssetSessionBudget();

  const assets = new Map<number, Asset>();
  const urls = new Map<string, number>();
  const suppressedImages = new Set<string>();
  const recordedImages = new Map<string, NetworkImage>();
  const nonAssetUrls = new Set<string>();
  let documentUrl: string | null = null;
  let queuedNetwork: unknown[] = [];
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let rescanTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<string, AssetSource[]>();
  const observedUrls = new Map<number, string>();
  const domContexts = new Map<number, AssetDomContext>();
  let srcObjectId: number | undefined;
  const ambiguousNetwork = new Map<string, NetworkImage>();
  const recordedBuffers = new Map<string, NetworkBinaryBuffer>();
  const repeatedDependencyUrls = new Set<string>();
  const modelDepUrls = new Map<number, Map<string, string>>();
  const networkMeta = new Map<
    number,
    Pick<NetworkImage, "startedAt" | "status" | "mime">
  >();
  const inline = new Set<string>();
  const readers = new Map<number, ReadImage>();
  const localReaders = new Map<number, () => Promise<Blob>>();
  const readCache = new Map<number, Promise<Blob>>();
  const svgPipelines = new Map<number, SvgPipelineResult>();

  function isStandaloneImage(asset: Pick<Asset, "format" | "category">) {
    return !isAdvancedAsset(asset) && !isMediaCategory(asset.category);
  }

  function suppressImage(url: string, remember = true) {
    if (remember && suppressedImages.size < MAX_ASSETS)
      suppressedImages.add(url);
    const id = urls.get(url);
    const asset = id === undefined ? undefined : assets.get(id);
    if (id === undefined || !asset || !isStandaloneImage(asset)) return;
    // Raw HAR readers have their own bounded registry for model dependencies.
    assets.delete(id);
    urls.delete(url);
    pending.delete(url);
    observedUrls.delete(id);
    domContexts.delete(id);
    networkMeta.delete(id);
    readers.delete(id);
    localReaders.delete(id);
    readCache.delete(id);
    svgPipelines.delete(id);
    budget.evict(`asset:${id}`);
  }

  function publish() {
    if (assets.size > 0) {
      const inputs = [...assets.values()].map((asset) => {
        const url =
          observedUrls.get(asset.id) ??
          [...urls].find(([, assetId]) => assetId === asset.id)?.[0];
        const domContext = domContexts.get(asset.id);
        return {
          asset,
          ...(url ? { url } : {}),
          ...(domContext ? { domContext } : {}),
        };
      });
      const classified = classifyAssetsSemantically(inputs);
      for (const [id, item] of assets) {
        const semantic = classified.get(id);
        const meaningful =
          semantic &&
          (semantic.isTexture ||
            semantic.evidence.length > 0 ||
            semantic.roles.some((r) => r !== "image"));
        const nextSemantic = meaningful ? semantic : undefined;
        if (JSON.stringify(item.semantic) === JSON.stringify(nextSemantic))
          continue;
        const { semantic: _old, ...rest } = item;
        assets.set(id, {
          ...rest,
          ...(nextSemantic ? { semantic: nextSemantic } : {}),
        });
      }
    }
    onAssets([...assets.values()]);
  }

  function reportDimensions(id: number, width: number, height: number) {
    const asset = assets.get(id);
    if (!active || !asset || !documentOrigin || !isStandaloneImage(asset))
      return;
    const url = [...urls].find(([, assetId]) => assetId === id)?.[0];
    if (url && isExternalSinglePixel(url, documentOrigin, { width, height })) {
      suppressImage(url);
      publish();
    }
  }

  function mergeSources(asset: Asset, sources: AssetSource[]) {
    return [...new Set([...asset.sources, ...sources])];
  }

  function registerNetworkCandidate(
    image: NetworkImage,
    extraSources: AssetSource[] = [],
    dimensions?: Asset["dimensions"],
  ) {
    const previous = recordedImages.get(image.url);
    if (
      previous &&
      previous.startedAt !== image.startedAt &&
      repeatedDependencyUrls.size < MAX_ASSETS
    )
      repeatedDependencyUrls.add(image.url);
    if (recordedImages.size < MAX_ASSETS * 2 || previous)
      recordedImages.set(image.url, image);
    nonAssetUrls.delete(image.url);
    if (image.url === documentUrl) return;
    if (suppressedImages.has(image.url) && isStandaloneImage(image)) return;
    const existingId = urls.get(image.url);
    const existing =
      existingId === undefined ? undefined : assets.get(existingId);
    if (
      !existing &&
      (assets.size >= MAX_ASSETS ||
        !hasHttpAssetEvidence(
          image.url,
          documentOrigin,
          image.format,
          dimensions,
          image.size,
        ))
    )
      return;
    const sources: AssetSource[] = [
      "network",
      ...extraSources,
      ...(pending.get(image.url) ?? []),
    ];
    pending.delete(image.url);
    const maxBytes = maxBytesForFormat(image.format);
    // Network HAR responses with unknown content.size are still readable up to format cap.
    const mediaStatus =
      existing?.mediaStatus ??
      (image.format === "hls" || image.format === "dash"
        ? "stream_manifest"
        : undefined);
    const readable =
      !mediaStatus &&
      (isMediaCategory(image.category)
        ? image.size !== null && image.size > 0 && image.size <= maxBytes
        : image.size === null || (image.size > 0 && image.size <= maxBytes));
    const prevMeta = existing ? networkMeta.get(existing.id) : undefined;
    const isFreshRevision =
      Boolean(existing) &&
      readable &&
      prevMeta !== undefined &&
      prevMeta.startedAt !== image.startedAt;
    const revision = isFreshRevision
      ? (existing?.revision ?? 1) + 1
      : (existing?.revision ?? 1);

    const observedDimensions = dimensions ?? existing?.dimensions;
    const sameFontResponse =
      existing?.category === "font" &&
      image.category === "font" &&
      existing.format === image.format &&
      prevMeta?.startedAt === image.startedAt;
    const asset: Asset = {
      ...(sameFontResponse ? existing : {}),
      id: existing?.id ?? ++nextId,
      format: image.format,
      category: image.category,
      name: image.name,
      size:
        sameFontResponse && existing.size !== null ? existing.size : image.size,
      readable,
      revision,
      ...(mediaStatus ? { mediaStatus } : {}),
      ...(image.formatConfidence &&
      !(sameFontResponse && existing.formatConfidence === "confirmed")
        ? { formatConfidence: image.formatConfidence }
        : {}),
      ...(observedDimensions ? { dimensions: observedDimensions } : {}),
      ...(existing?.observedSize
        ? { observedSize: existing.observedSize }
        : {}),
      sources: existing ? mergeSources(existing, sources) : sources,
    };
    // Preserve an already readable response if a later duplicate has no body.
    if (
      existing &&
      !mediaStatus &&
      readers.has(existing.id) &&
      !canReadAsset(asset)
    ) {
      assets.set(existing.id, {
        ...existing,
        sources: mergeSources(existing, sources),
      });
      return;
    }
    if (isFreshRevision && existing) {
      readCache.delete(existing.id);
      svgPipelines.delete(existing.id);
      budget.evict(`asset:${existing.id}`);
    }
    urls.set(image.url, asset.id);
    networkMeta.set(asset.id, {
      startedAt: image.startedAt,
      status: image.status,
      mime: image.mime,
    });
    assets.set(asset.id, asset);
    if (readable) readers.set(asset.id, image.read);
    else readers.delete(asset.id);
  }

  function accept(entry: unknown) {
    if (!active || timeOrigin === null) return;
    const image = networkImage(entry);
    if (image) {
      // Allow 50ms sub-millisecond clock rounding between HAR ISO timestamps and performance.timeOrigin.
      if (image.startedAt < Math.floor(timeOrigin) - 50) return;
      const previousId = urls.get(image.url);
      const previous =
        previousId === undefined ? undefined : networkMeta.get(previousId);
      if (
        previous &&
        previous.startedAt !== image.startedAt &&
        repeatedDependencyUrls.size < MAX_ASSETS
      )
        repeatedDependencyUrls.add(image.url);
      registerNetworkCandidate(image);
      return;
    }
    const nonAsset = networkNonAsset(entry);
    if (nonAsset && nonAsset.startedAt >= Math.floor(timeOrigin) - 50) {
      if (nonAssetUrls.size < MAX_ASSETS) nonAssetUrls.add(nonAsset.url);
      recordedImages.delete(nonAsset.url);
      ambiguousNetwork.delete(nonAsset.url);
      suppressImage(nonAsset.url, false);
      return;
    }
    const binCandidate = networkBinaryBufferCandidate(entry);
    if (binCandidate && binCandidate.startedAt >= Math.floor(timeOrigin) - 50) {
      if (
        recordedBuffers.size < MAX_ASSETS ||
        recordedBuffers.has(binCandidate.url)
      ) {
        const previous = recordedBuffers.get(binCandidate.url);
        if (
          previous &&
          previous.startedAt !== binCandidate.startedAt &&
          repeatedDependencyUrls.size < MAX_ASSETS
        )
          repeatedDependencyUrls.add(binCandidate.url);
        recordedBuffers.set(binCandidate.url, binCandidate);
      }
      return;
    }
    const ambiguous = networkAmbiguousCandidate(entry);
    if (ambiguous && ambiguous.startedAt >= Math.floor(timeOrigin) - 50) {
      const pendingSources = pending.get(ambiguous.url);
      if (pendingSources) {
        registerNetworkCandidate(ambiguous, pendingSources);
        if (urls.has(ambiguous.url)) return;
      }
      if (
        ambiguousNetwork.size < MAX_ASSETS ||
        ambiguousNetwork.has(ambiguous.url)
      ) {
        ambiguousNetwork.set(ambiguous.url, ambiguous);
      }
    }
  }

  function flushNetwork() {
    const entries = queuedNetwork;
    queuedNetwork = [];
    for (const entry of entries) accept(entry);
  }

  function onRequest(entry: unknown) {
    if (!active || timeOrigin === null) return;
    // Existing asset revisions must invalidate their old bytes immediately.
    // Only new candidates wait for the next bounded DOM eligibility scan.
    const image = networkImage(entry) ?? networkAmbiguousCandidate(entry);
    const nonAsset = networkNonAsset(entry);
    const buffer = networkBinaryBufferCandidate(entry);
    if (!image && !nonAsset && !buffer) return;
    if (nonAsset || buffer || (image && urls.has(image.url))) {
      accept(entry);
      publish();
    } else if (queuedNetwork.length < 1000) {
      queuedNetwork.push(entry);
    }
    if (!scanning && scanTimer === undefined) {
      scanTimer = scope.setTimeout(() => {
        scanTimer = undefined;
        scan();
      }, 350);
    }
  }

  // A network event is not required for late DOM, font or model discovery.
  // Keep one bounded, non-overlapping scan scheduled per active document.
  function scheduleRescan() {
    if (!active || timeOrigin === null || rescanTimer !== undefined) return;
    rescanTimer = scope.setTimeout(() => {
      rescanTimer = undefined;
      scan();
    }, 5000);
  }

  function scan() {
    if (!active || timeOrigin === null || scanning) return;
    if (rescanTimer !== undefined) {
      scope.clearTimeout(rescanTimer);
      rescanTimer = undefined;
    }
    scanning = true;
    const scanOp = scope.begin();
    activeScanOp = scanOp;
    const ownedTimer = scanOp.setTimeout(() => {
      if (activeScanOp === scanOp) {
        activeScanOp = null;
        scanning = false;
        scanOp.cancel();
        flushNetwork();
        publish();
        scheduleRescan();
      }
    }, 10000);
    chrome.devtools.inspectedWindow.eval(
      DEVTOOLS_DOM_SCAN,
      (result: unknown, exceptionInfo: unknown) => {
        if (!active || !scanOp.isCurrent() || activeScanOp !== scanOp) {
          return;
        }
        scanOp.clearTimeout(ownedTimer);
        activeScanOp = null;
        scanning = false;
        if (exceptionInfo) {
          flushNetwork();
          publish();
          scheduleRescan();
          return;
        }
        if (typeof result === "object" && result !== null) {
          const identity = result as Record<string, unknown>;
          if (
            typeof identity.origin === "string" &&
            httpOrigin(identity.origin) !== documentOrigin
          ) {
            stop();
            return;
          }
          if (
            typeof identity.timeOrigin === "number" &&
            identity.timeOrigin !== timeOrigin
          ) {
            if (documentOrigin) beginDocument(sessionDeadline, documentOrigin);
            else stop();
            return;
          }
        }
        const snapshot = parseDomSnapshot(result);
        if (documentOrigin && typeof result === "object" && result !== null) {
          const raw = result as Record<string, unknown>;
          documentUrl = htmlDocumentUrl(raw.href, raw.documentMime);
          if (documentUrl) suppressImage(documentUrl);
          for (const url of parseSuppressedImageUrls(
            raw.suppressedImageUrls,
            documentOrigin,
          )) {
            suppressImage(url);
          }
        }
        // Collect negative evidence before admitting queued HAR candidates.
        for (const item of snapshot.urls) {
          if (
            documentOrigin &&
            isExternalSinglePixel(item.url, documentOrigin, item.dimensions)
          )
            suppressImage(item.url);
        }
        flushNetwork();
        for (const item of snapshot.urls) {
          if (item.url === documentUrl || nonAssetUrls.has(item.url)) continue;
          if (documentOrigin && item.dimensions) {
            if (
              isExternalSinglePixel(item.url, documentOrigin, item.dimensions)
            ) {
              suppressImage(item.url);
              continue;
            }
            suppressedImages.delete(item.url);
            const recorded = recordedImages.get(item.url);
            if (recorded && !urls.has(item.url))
              registerNetworkCandidate(recorded, item.sources ?? [item.source]);
          }
          if (suppressedImages.has(item.url)) continue;
          const itemSources: AssetSource[] = item.sources ?? [item.source];
          const id = urls.get(item.url);
          const existing = id === undefined ? undefined : assets.get(id);
          if (existing) {
            observedUrls.set(existing.id, item.url);
            if (item.domContext && !domContexts.has(existing.id)) {
              domContexts.set(existing.id, item.domContext);
            }
            assets.set(existing.id, {
              ...existing,
              ...(item.dimensions && !existing.dimensions
                ? { dimensions: item.dimensions }
                : {}),
              ...(item.observedSize ? { observedSize: item.observedSize } : {}),
              sources: mergeSources(existing, itemSources),
            });
            continue;
          }
          if (!item.classification) {
            const amb = ambiguousNetwork.get(item.url);
            if (amb) {
              registerNetworkCandidate(amb, itemSources, item.dimensions);
              const registeredId = urls.get(item.url);
              if (registeredId !== undefined) {
                ambiguousNetwork.delete(item.url);
                observedUrls.set(registeredId, item.url);
                continue;
              }
            }
            if (pending.size < MAX_ASSETS || pending.has(item.url)) {
              pending.set(item.url, [
                ...new Set([...(pending.get(item.url) ?? []), ...itemSources]),
              ]);
            }
          }
          if (
            assets.size >= MAX_ASSETS ||
            !hasHttpAssetEvidence(
              item.url,
              documentOrigin,
              item.classification?.format,
              item.dimensions,
              item.observedSize,
            )
          )
            continue;
          const asset: Asset = {
            ...(item.classification ?? {
              format: "unknown",
              category: "image",
            }),
            id: ++nextId,
            name: item.name || assetFilename(new URL(item.url), "unknown"),
            formatConfidence: "inferred",
            size: null,
            readable:
              typeof chrome.devtools.inspectedWindow.getResources ===
              "function",
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            ...(item.observedSize ? { observedSize: item.observedSize } : {}),
            sources: itemSources,
          };
          urls.set(item.url, asset.id);
          observedUrls.set(asset.id, item.url);
          if (item.domContext) domContexts.set(asset.id, item.domContext);
          assets.set(asset.id, asset);
        }
        for (const item of snapshot.media ?? []) {
          const id = item.url ? urls.get(item.url) : srcObjectId;
          const existing = id === undefined ? undefined : assets.get(id);
          if (!existing && assets.size >= MAX_ASSETS) break;
          const assetId = id ?? ++nextId;
          const blob =
            item.url &&
            isLocalBlobUrl(item.url) &&
            new URL(item.url).origin === documentOrigin;
          const format =
            existing &&
            isMediaCategory(existing.category) &&
            existing.format !== "unknown"
              ? existing.format
              : item.format;
          const mediaStatus =
            existing?.mediaStatus === "protected"
              ? "protected"
              : (item.status ?? existing?.mediaStatus);
          if (item.url) urls.set(item.url, assetId);
          else srcObjectId = assetId;
          if (
            mediaStatus === "protected" ||
            mediaStatus === "stream_manifest"
          ) {
            readers.delete(assetId);
            localReaders.delete(assetId);
            readCache.delete(assetId);
            budget.evict(`asset:${assetId}`);
          } else if (blob) {
            localReaders.set(
              assetId,
              async () =>
                (
                  await readLocalBlob(
                    item.url,
                    () => active && scanOp.isCurrent(),
                    "media",
                    scanOp.signal,
                  )
                ).blob,
            );
          } else if (
            item.url &&
            (isMediaFile(format) || extendedFormat(format)) &&
            !mediaStatus
          ) {
            observedUrls.set(assetId, item.url);
          }
          assets.set(assetId, {
            ...existing,
            id: assetId,
            format,
            category: item.category,
            ...(item.duration ? { duration: item.duration } : {}),
            ...(item.observedSize ? { observedSize: item.observedSize } : {}),
            ...(item.poster ? { poster: item.poster } : {}),
            name:
              existing?.name ??
              (item.url && !blob
                ? assetFilename(new URL(item.url), format)
                : `${item.category}-${assetId}`),
            size: existing?.size ?? null,
            readable:
              mediaStatus !== "protected" &&
              mediaStatus !== "stream_manifest" &&
              Boolean(
                blob ||
                  (!mediaStatus &&
                    existing &&
                    isMediaCategory(existing.category) &&
                    existing.readable),
              ),
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            ...(mediaStatus ? { mediaStatus } : {}),
            sources: existing
              ? mergeSources(existing, ["dom"])
              : blob
                ? ["dom", "blob"]
                : ["dom"],
          });
        }
        for (const item of snapshot.locals) {
          if (item.modelReference) continue;
          const existingId = urls.get(item.url);
          const existing =
            existingId === undefined ? undefined : assets.get(existingId);
          if (existing) {
            assets.set(existing.id, {
              ...existing,
              ...(item.dimensions && !existing.dimensions
                ? { dimensions: item.dimensions }
                : {}),
              sources: mergeSources(existing, [item.source]),
            });
            continue;
          }
          if (
            assets.size >= MAX_ASSETS ||
            localBytes + item.url.length > MAX_LOCAL_TOTAL
          ) {
            continue;
          }
          const id = ++nextId;
          if (item.url.startsWith("data:")) {
            try {
              const { blob, svg } = readDataImage(item.url);
              const classification = classifyAssetMimeType(blob.type);
              if (!classification) continue;
              assets.set(id, {
                ...classification,
                id,
                name: `data-${id}.${classification.format}`,
                size: blob.size,
                readable: true,
                ...(item.dimensions ? { dimensions: item.dimensions } : {}),
                ...(svg?.diagnostic
                  ? { status: svg.status, diagnostic: svg.diagnostic }
                  : {}),
                sources: ["data", item.source],
              });
              if (svg) svgPipelines.set(id, svg);
              localReaders.set(id, () => Promise.resolve(blob));
            } catch {
              continue;
            }
          } else {
            assets.set(id, {
              id,
              name: `blob-${id}`,
              format: "unknown",
              category: "image",
              size: null,
              ...(item.dimensions ? { dimensions: item.dimensions } : {}),
              readable: true,
              sources: ["blob", item.source],
            });
            localReaders.set(id, async () => {
              const result = await readLocalBlob(
                item.url,
                () => active && scanOp.isCurrent(),
              );
              if (result.svg && scanOp.isCurrent())
                svgPipelines.set(id, result.svg);
              return result.blob;
            });
          }
          urls.set(item.url, id);
          localBytes += item.url.length;
        }
        for (const resolved of resolveInlineSvgs(
          snapshot.svgs,
          snapshot.svgHints,
        )) {
          const {
            code,
            original,
            name,
            reconstructed,
            hasReconstructedAnimation,
            diagnostic: resolveDiagnostic,
          } = resolved;
          if (assets.size >= MAX_ASSETS || inline.has(code)) continue;
          const size = new TextEncoder().encode(code).length;
          const retained =
            size + (original ? new TextEncoder().encode(original).length : 0);
          if (inlineBytes + retained > MAX_INLINE_TOTAL) break;

          if (resolveDiagnostic) {
            inline.add(code);
            inlineBytes += retained;
            const id = ++nextId;
            assets.set(id, {
              id,
              format: "svg",
              category: "vector",
              name: name ?? `inline-${id}.svg`,
              ...(original ? { svgOriginal: original } : {}),
              size,
              readable: false,
              status: resolveDiagnostic.status,
              diagnostic: resolveDiagnostic,
              sources: ["inline"],
            });
            continue;
          }

          let pipeline: SvgPipelineResult | undefined;
          let failureDiag: SvgDiagnostic | undefined;
          try {
            pipeline = createSvgPipeline(code, "", MAX_ASSET_BYTES);
            if (original) {
              pipeline = {
                ...pipeline,
                originalSource: original,
                reconstructedSource: code,
                hasReconstructedAnimation: Boolean(hasReconstructedAnimation),
              };
            }
          } catch (error) {
            failureDiag =
              error instanceof SvgStageError
                ? error.diagnostic
                : {
                    stage: "security_validation",
                    status: "export_restricted",
                    reason: "svg_pipeline_failed",
                  };
          }

          inline.add(code);
          inlineBytes += retained;
          const id = ++nextId;
          if (!pipeline) {
            assets.set(id, {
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
            continue;
          }

          svgPipelines.set(id, pipeline);
          assets.set(id, {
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
            status: pipeline.status,
            ...(pipeline.diagnostic ? { diagnostic: pipeline.diagnostic } : {}),
            sources: ["inline"],
          });
          readers.set(id, (callback) => callback(code, ""));
        }
        publish();
        scheduleRescan();
      },
    );
  }

  function clearDocument() {
    scope.invalidate();
    activeScanOp = null;
    scanning = false;
    inlineBytes = 0;
    localBytes = 0;
    timeOrigin = null;
    budget.clear();
    assets.clear();
    urls.clear();
    suppressedImages.clear();
    recordedImages.clear();
    nonAssetUrls.clear();
    documentUrl = null;
    queuedNetwork = [];
    scanTimer = undefined;
    rescanTimer = undefined;
    pending.clear();
    observedUrls.clear();
    domContexts.clear();
    srcObjectId = undefined;
    ambiguousNetwork.clear();
    recordedBuffers.clear();
    repeatedDependencyUrls.clear();
    modelDepUrls.clear();
    networkMeta.clear();
    inline.clear();
    readers.clear();
    localReaders.clear();
    localQueue = Promise.resolve();
    readCache.clear();
    svgPipelines.clear();
    onAssets([]);
  }

  function stop() {
    active = false;
    documentOrigin = null;
    lastTimeOrigin = null;
    sessionDeadline = 0;
    chrome.devtools.network.onRequestFinished.removeListener(onRequest);
    chrome.devtools.network.onNavigated.removeListener(onNavigated);
    clearDocument();
    onActive(false);
  }

  function reload() {
    chrome.devtools.inspectedWindow.reload({ ignoreCache: true });
    if (!active) return;
    clearDocument();
    scope.setTimeout(stop, Math.max(0, sessionDeadline - Date.now()));
  }

  function httpOrigin(value: unknown): string | null {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password
        ? url.origin
        : null;
    } catch {
      return null;
    }
  }

  function onNavigated(url: string) {
    const origin = httpOrigin(url);
    if (!active || !origin || origin !== documentOrigin) {
      stop();
      return;
    }
    beginDocument(sessionDeadline, origin);
  }

  function start() {
    beginDocument(Date.now() + MAX_SESSION_MS);
  }

  function beginDocument(deadline: number, expectedOrigin?: string) {
    if (expectedOrigin) {
      clearDocument();
      onActive(false);
    } else {
      stop();
    }
    if (deadline <= Date.now()) {
      stop();
      return;
    }
    active = true;
    sessionDeadline = deadline;
    const previousTimeOrigin = lastTimeOrigin;
    const op = scope.begin();
    onActive(true);
    if (!expectedOrigin) {
      chrome.devtools.network.onRequestFinished.addListener(onRequest);
      chrome.devtools.network.onNavigated.addListener(onNavigated);
    }
    scope.setTimeout(stop, Math.max(0, deadline - Date.now()));

    function identify(attempt = 0) {
      chrome.devtools.inspectedWindow.eval(
        "({ timeOrigin: performance.timeOrigin, origin: location.origin })",
        (result: unknown, exceptionInfo: unknown) => {
          if (!active || !op.isCurrent()) return;
          const data =
            typeof result === "object" && result !== null
              ? (result as Record<string, unknown>)
              : null;
          const documentTime = data?.timeOrigin;
          if (
            exceptionInfo ||
            typeof documentTime !== "number" ||
            !Number.isFinite(documentTime) ||
            documentTime <= 0
          ) {
            // Chromium can emit navigation before the new execution context
            // answers eval. Keep the prior session deadline while it settles.
            if (attempt < 40) op.setTimeout(() => identify(attempt + 1), 500);
            else stop();
            return;
          }
          const origin = httpOrigin(data?.origin);
          if (!origin || (expectedOrigin && origin !== expectedOrigin)) {
            stop();
            return;
          }
          // SPA/hash navigation can preserve timeOrigin. Give a new execution
          // context a short settling window, then resume a valid same-origin
          // document instead of silently turning inspection off.
          if (
            expectedOrigin &&
            documentTime === previousTimeOrigin &&
            attempt < 20
          ) {
            op.setTimeout(() => identify(attempt + 1), 150);
            return;
          }
          documentOrigin = origin;
          timeOrigin = documentTime;
          lastTimeOrigin = documentTime;
          // Do not let an unavailable HAR snapshot block live inspection.
          const harTimer = op.setTimeout(scan, 3000);
          chrome.devtools.network.getHAR((log) => {
            if (!active || !op.isCurrent()) return;
            op.clearTimeout(harTimer);
            const entries = Array.isArray(log?.entries) ? log.entries : [];
            queuedNetwork = [...entries.slice(-1000), ...queuedNetwork].slice(
              -1000,
            );
            scan();
          });
        },
      );
    }
    identify();
  }

  function updateAssetAfterRead(
    asset: Asset,
    blob: Blob,
    svg?: SvgPipelineResult,
    rasterInfo?: RasterHeaderInfo | null,
  ) {
    if (svg) svgPipelines.set(asset.id, svg);
    const current = assets.get(asset.id);
    const classification = classifyAssetMimeType(blob.type);
    if (current && classification) {
      const {
        animated: _oldAnimation,
        diagnostic: _oldDiagnostic,
        mediaStatus,
        ...base
      } = current;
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
          : current.dimensions;
      if (dimensions && isStandaloneImage(classification)) {
        reportDimensions(asset.id, dimensions.width, dimensions.height);
        if (!assets.has(asset.id)) return;
      }
      const updated: Asset = {
        ...base,
        ...classification,
        ...(!isMediaCategory(classification.category) && mediaStatus
          ? { mediaStatus }
          : {}),
        category,
        ...(animated !== undefined ? { animated } : {}),
        ...(dimensions ? { dimensions } : {}),
        formatConfidence: "confirmed",
        name: exportName(current, blob),
        size: blob.size,
        status: svg ? svg.status : "ready",
        ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
      };
      if (
        current.formatConfidence !== "confirmed" ||
        current.format !== updated.format ||
        current.category !== updated.category ||
        current.size !== updated.size ||
        current.status !== updated.status ||
        current.animated !== updated.animated ||
        !current.dimensions !== !updated.dimensions
      ) {
        assets.set(asset.id, updated);
        publish();
      }
    }
  }

  function recordAttempt(id: number, attempt: AcquisitionAttempt) {
    const asset = assets.get(id);
    const url = observedUrls.get(id);
    if (
      asset?.format === "unknown" &&
      url &&
      attempt.httpStatus === 200 &&
      isNonAssetMime(attempt.mime ?? "")
    ) {
      suppressImage(url);
      publish();
      return;
    }
    if (asset)
      assets.set(id, {
        ...asset,
        ...(attempt.bytes !== undefined &&
        attempt.bytes > 0 &&
        attempt.httpStatus === 200 &&
        (attempt.strategy === "page_cors" ||
          attempt.strategy === "extension_host")
          ? { observedSize: attempt.bytes }
          : {}),
        acquisition: [...(asset.acquisition ?? []).slice(-5), attempt],
      });
  }

  function recordReadError(asset: Asset, error: unknown) {
    const current = assets.get(asset.id);
    if (current && error instanceof SvgStageError) {
      assets.set(asset.id, {
        ...current,
        status: error.diagnostic.status,
        diagnostic: error.diagnostic,
      });
      publish();
    } else if (current?.category === "font" && current.status === "loading") {
      assets.set(asset.id, { ...current, status: "source_unavailable" });
      publish();
    }
  }

  function commitBlobToBudget(
    assetId: number,
    blob: Blob,
    svg?: SvgPipelineResult,
  ) {
    const derivedBytes = svg
      ? svg.previewBlob.size +
        (svg.exportDecision.svgText?.length ?? 0) +
        (svg.reconstructedSource?.length ?? 0)
      : 0;
    const total = blob.size + derivedBytes;
    const key = `asset:${assetId}`;
    const ok = budget.commit(key, total, "original", {
      onEvict: () => {
        readCache.delete(assetId);
        svgPipelines.delete(assetId);
      },
    });
    if (!ok) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "session_budget_exceeded",
      );
    }
  }

  async function readUncached(
    asset: Asset,
    op: ReturnType<typeof scope.begin>,
    allowAuthorized: boolean,
  ): Promise<Blob> {
    const isCurrent = () =>
      active &&
      op.isCurrent() &&
      assets.has(asset.id) &&
      assets.get(asset.id)?.revision === asset.revision &&
      assets.get(asset.id)?.mediaStatus !== "protected";
    const reservation = budget.reserveRead(
      `asset:${asset.id}`,
      asset.size ?? maxBytesForFormat(asset.format),
    );
    if (!reservation) {
      throw new SvgStageError(
        "oversize",
        "decoding",
        "size_limit_exceeded",
        "session_budget_exceeded",
      );
    }
    try {
      const local = localReaders.get(asset.id);
      if (active && local) {
        const task = localQueue
          .catch(() => undefined)
          .then(async () => {
            if (!isCurrent()) {
              throw new Error("unavailable");
            }
            const blob = await local();
            if (!isCurrent()) {
              throw new Error("unavailable");
            }
            let svg = svgPipelines.get(asset.id);
            let rasterInfo: RasterHeaderInfo | null = null;
            if (!svg && blob.type === "image/svg+xml") {
              svg = createSvgPipelineFromBytes(
                new Uint8Array(await blob.arrayBuffer()),
                MAX_ASSET_BYTES,
              );
            } else if (blob.type !== "image/svg+xml") {
              const cls = classifyAssetMimeType(blob.type);
              if (cls && isRasterFormat(cls.format)) {
                rasterInfo = parseRasterDimensions(
                  new Uint8Array(await blob.arrayBuffer()),
                  cls.format,
                );
              }
            }
            if (!isCurrent()) throw responseUnavailable("inspection_changed");
            commitBlobToBudget(asset.id, blob, svg);
            updateAssetAfterRead(asset, blob, svg, rasterInfo);
            return blob;
          });
        localQueue = task;
        return await task;
      }
      const reader = readers.get(asset.id);
      if (!isCurrent() || !canReadAsset(assets.get(asset.id) ?? asset)) {
        throw responseUnavailable("missing_response_body");
      }
      const targetUrl = [...urls].find(([, id]) => id === asset.id)?.[0];
      let body: { content: string; encoding: string };
      if (
        isModelFormat(asset.format) ||
        isFontFormat(asset.format) ||
        isTextureFormat(asset.format) ||
        isMediaCategory(asset.category)
      ) {
        if (isFontFormat(asset.format) && !reader) {
          body = await readRecordedImage(targetUrl, undefined, isCurrent);
        } else {
          const recorded =
            reader ??
            ((isModelFormat(asset.format) || isTextureFormat(asset.format)) &&
            targetUrl &&
            observedUrls.get(asset.id) === targetUrl
              ? await findRecordedResource(targetUrl, isCurrent)
              : undefined);
          if (!recorded) throw responseUnavailable("missing_response_body");
          body = await readRecordedBody(
            recorded,
            isCurrent,
            maxBytesForFormat(asset.format),
          );
        }
      } else {
        try {
          const recorded = await readRecordedImage(
            targetUrl,
            reader,
            isCurrent,
          );
          body = recorded;
          const size =
            recorded.encoding === "base64"
              ? Math.floor((recorded.content.length * 3) / 4)
              : new TextEncoder().encode(recorded.content).length;
          const meta =
            recorded.strategy === "har" ? networkMeta.get(asset.id) : undefined;
          recordAttempt(
            asset.id,
            describeRead(recorded.strategy, "available", { ...meta, size }),
          );
        } catch (error) {
          if (isCurrent())
            recordAttempt(
              asset.id,
              describeRead(
                targetUrl ? "loaded_resource" : "har",
                "unavailable",
              ),
            );
          const observedUrl = observedUrls.get(asset.id);
          const permission = observedUrl && hostPermissionPattern(observedUrl);
          if (
            !allowAuthorized ||
            !isCurrent() ||
            !observedUrl ||
            !permission ||
            !(error instanceof SvgStageError) ||
            error.diagnostic.status !== "source_unavailable" ||
            !(await hasHostPermission(permission)) ||
            !isCurrent()
          )
            throw error;
          const { blob, svg } = await readAuthorizedImage(
            observedUrl,
            permission,
            op.signal,
            (attempt) => {
              if (isCurrent()) recordAttempt(asset.id, attempt);
            },
          );
          const format = classifyAssetMimeType(blob.type)?.format;
          const rasterInfo =
            format && isRasterFormat(format)
              ? parseRasterDimensions(
                  new Uint8Array(await blob.arrayBuffer()),
                  format,
                )
              : null;
          if (!isCurrent()) throw responseUnavailable("inspection_changed");
          commitBlobToBudget(asset.id, blob, svg);
          updateAssetAfterRead(asset, blob, svg, rasterInfo);
          return blob;
        }
      }
      if (!isCurrent()) throw responseUnavailable("inspection_changed");
      const { content, encoding } = body;
      if (extendedFormat(asset.format)) {
        const blob = await inspectExtendedBytes(
          decodeAssetBytes(
            content,
            encoding,
            "png",
            maxBytesForFormat(asset.format),
          ),
          asset.format,
        );
        if (!isCurrent()) throw responseUnavailable("inspection_changed");
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      if (isMediaFile(asset.format)) {
        const blob = await validatedMediaBlob(
          decodeAssetBytes(content, encoding, "png", MAX_MEDIA_BYTES),
          asset.format,
          op.signal,
        );
        if (!isCurrent()) throw responseUnavailable("inspection_changed");
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      if (isFontFormat(asset.format)) {
        const blob = new Blob(
          [decodeAssetBytes(content, encoding, "png", MAX_ASSET_BYTES)],
          { type: `font/${asset.format}` },
        );
        await inspectFontBlob(blob, asset.format, op.signal);
        if (!isCurrent()) throw responseUnavailable("inspection_changed");
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      if (isModelFormat(asset.format)) {
        const blob = createModelBlob(content, encoding, asset.format);
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      if (isTextureFormat(asset.format)) {
        const blob = createTextureBlob(content, encoding, asset.format);
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      let format: AssetFormat = asset.format;
      if (format === "unknown" || asset.formatConfidence === "inferred") {
        const bytes =
          encoding === "base64"
            ? Uint8Array.from(atob(content.replace(/\s+/g, "")), (c) =>
                c.charCodeAt(0),
              )
            : new TextEncoder().encode(content);
        const sniffed =
          sniffImageFormat(bytes) ??
          sniffTextureFormat(bytes) ??
          sniffModelFormat(bytes);
        if (sniffed) format = sniffed;
        else if (format === "unknown")
          throw new SvgStageError(
            "unsupported",
            "mime_classification",
            "invalid_svg",
            "unrecognized_image_format",
          );
      }
      if (isModelFormat(format)) {
        const blob = createModelBlob(content, encoding, format);
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      if (isTextureFormat(format)) {
        const blob = createTextureBlob(content, encoding, format);
        commitBlobToBudget(asset.id, blob);
        updateAssetAfterRead(asset, blob);
        return blob;
      }
      if (format === "svg") {
        const pipeline =
          svgPipelines.get(asset.id) ??
          createSvgPipeline(content, encoding, MAX_ASSET_BYTES);
        commitBlobToBudget(asset.id, pipeline.previewBlob, pipeline);
        updateAssetAfterRead(asset, pipeline.previewBlob, pipeline);
        return pipeline.previewBlob;
      }
      if (!isRasterFormat(format)) throw new Error("unsupported");
      const bytes = decodeAssetBytes(content, encoding, format);
      const rasterInfo = parseRasterDimensions(bytes, format);
      const blob = createAssetBlob(content, encoding, format);
      commitBlobToBudget(asset.id, blob);
      updateAssetAfterRead(asset, blob, undefined, rasterInfo);
      return blob;
    } finally {
      reservation.release();
    }
  }

  async function read(request: Asset, allowAuthorized = false): Promise<Blob> {
    const asset = assets.get(request.id);
    if (!active || !asset || asset.mediaStatus === "protected")
      throw new Error("unavailable");
    let pendingRead = readCache.get(asset.id);
    if (pendingRead) {
      budget.touch(`asset:${asset.id}`);
      try {
        return await pendingRead;
      } catch (error) {
        if (
          !allowAuthorized ||
          !(error instanceof SvgStageError) ||
          error.diagnostic.status !== "source_unavailable" ||
          !assets.has(asset.id)
        )
          throw error;
        const newRead = readCache.get(asset.id);
        if (newRead) return newRead;
      }
    }
    const op = scope.begin();
    pendingRead = readUncached(asset, op, allowAuthorized)
      .catch((error) => {
        if (
          active &&
          op.isCurrent() &&
          readCache.get(asset.id) === pendingRead
        ) {
          readCache.delete(asset.id);
          recordReadError(asset, error);
        }
        throw error;
      })
      .finally(() => op.cancel());
    readCache.set(asset.id, pendingRead);
    if (
      asset.category === "font" &&
      asset.status === undefined &&
      !asset.diagnostic
    ) {
      assets.set(asset.id, { ...asset, status: "loading" });
      publish();
    }
    return pendingRead;
  }

  async function readVisible(
    request: Asset,
    allowAuthorized = false,
  ): Promise<Blob> {
    const current = assets.get(request.id);
    if (!current) throw new Error("unavailable");
    const blob = await read(request, allowAuthorized);
    const latest = assets.get(request.id);
    if (!latest) throw new Error("unavailable");
    return blob;
  }

  async function inspectSvg(asset: Asset): Promise<SvgPipelineResult | null> {
    const current = assets.get(asset.id);
    if (!current) throw new Error("unavailable");
    const existing = svgPipelines.get(asset.id);
    if (existing) return existing;
    const blob = await readVisible(asset);
    const cached = svgPipelines.get(asset.id);
    if (cached) return cached;
    if (blob.type === "image/svg+xml") {
      const pipeline = createSvgPipelineFromBytes(
        new Uint8Array(await blob.arrayBuffer()),
        MAX_ASSET_BYTES,
      );
      svgPipelines.set(asset.id, pipeline);
      return pipeline;
    }
    return null;
  }

  function resolveTargetUrl(
    base: string | undefined,
    uri: string,
  ): string | null {
    if (!base) return null;
    try {
      const target = new URL(uri, base);
      if (
        !["http:", "https:"].includes(target.protocol) ||
        target.username ||
        target.password
      ) {
        return null;
      }
      target.hash = "";
      return target.href;
    } catch {
      return null;
    }
  }

  async function modelDetails(
    asset: Asset,
    blob: Blob,
    signal?: AbortSignal,
  ): Promise<ModelDetails> {
    if (!isModelFormat(asset.format)) throw new Error("not a model");
    const base = [...urls].find(([, id]) => id === asset.id)?.[0];
    const resolvedTargets = new Map<string, string>();
    const resolveDep: DependencyResolver = (req) => {
      const href = resolveTargetUrl(base, req.uri);
      if (!href) {
        return { status: "missing", matchedAsset: null };
      }
      resolvedTargets.set(`${req.role}:${req.index}`, href);
      if (req.role === "buffer") {
        const buf = recordedBuffers.get(href);
        if (!buf) return { status: "missing", matchedAsset: null };
        if (
          buf.size !== null &&
          req.expectedByteLength !== undefined &&
          buf.size < req.expectedByteLength
        ) {
          return {
            status: "missing",
            matchedAsset: buf.name,
            byteLength: buf.size,
          };
        }
        return {
          status: "present",
          matchedAsset: buf.name,
          byteLength: buf.size,
        };
      }
      const id = urls.get(href);
      const entry = id === undefined ? undefined : assets.get(id);
      if (entry && entry.category !== "model") {
        if (!canReadAsset(entry)) {
          return {
            status: "missing",
            matchedAsset: entry.name,
            byteLength: entry.size,
          };
        }
        return {
          status: readCache.has(entry.id) ? "validated" : "present",
          matchedAsset: entry.name,
          byteLength: entry.size,
        };
      }
      const ambig =
        (suppressedImages.has(href) ? recordedImages.get(href) : undefined) ??
        ambiguousNetwork.get(href);
      if (ambig) {
        const readable =
          ambig.size === null ||
          (ambig.size > 0 && ambig.size <= MAX_ASSET_BYTES);
        return {
          status: readable ? "present" : "missing",
          matchedAsset: ambig.name,
          byteLength: ambig.size,
        };
      }
      return { status: "missing", matchedAsset: null };
    };
    const op = scope.begin();
    const jobSignal = signal ? AbortSignal.any([signal, op.signal]) : op.signal;
    try {
      let details: ModelDetails;
      if (typeof Worker === "undefined") {
        details = inspectModel(
          new Uint8Array(await blob.arrayBuffer()),
          asset.format,
          {
            resolveDependency: resolveDep,
          },
        );
      } else {
        const result = await assetWorker.run(
          { operation: "model.inspect", blob, format: asset.format },
          jobSignal,
        );
        jobSignal.throwIfAborted();
        details = resolveInspectedModel(
          result.details,
          result.dependencies,
          resolveDep,
        );
      }
      jobSignal.throwIfAborted();
      modelDepUrls.set(asset.id, resolvedTargets);
      return details;
    } finally {
      op.cancel();
    }
  }

  async function modelRenderSource(
    asset: Asset,
    blob: Blob,
    userSignal: AbortSignal,
  ) {
    if (asset.format !== "gltf") return blob;
    const op = scope.begin();
    const signal = AbortSignal.any([op.signal, userSignal]);
    const reservation = budget.reserveRead(
      `model-preview:${asset.id}`,
      MAX_MODEL_BYTES,
    );
    try {
      if (!reservation) throw new Error("model dependency budget");
      const details = await modelDetails(asset, blob, signal);
      const dependencies = details.dependencies.filter(
        (dep) => dep.sourceKind === "external",
      );
      if (!dependencies.length) return blob;
      if (!details.packageReady || dependencies.length > 24)
        throw new Error("model dependencies");
      const targets = modelDepUrls.get(asset.id);
      const doc: {
        buffers?: Array<{ uri?: string }>;
        images?: Array<{ uri?: string }>;
      } = JSON.parse(await blob.text());
      let documentBudget = MAX_MODEL_BYTES - blob.size;
      for (const dep of dependencies) {
        signal.throwIfAborted();
        const href = targets?.get(dep.id);
        if (!href || repeatedDependencyUrls.has(href) || !dep.safeRelativePath)
          throw new Error("ambiguous model dependency");
        const id = urls.get(href);
        const reader =
          dep.role === "buffer"
            ? recordedBuffers.get(href)?.read
            : id !== undefined && networkMeta.has(id)
              ? readers.get(id)
              : suppressedImages.has(href)
                ? recordedImages.get(href)?.read
                : undefined;
        if (!reader) throw new Error("unrecorded model dependency");
        const limit = Math.min(
          Math.floor(documentBudget / 4) * 3,
          dep.role === "buffer" ? MAX_MODEL_BYTES : MAX_ASSET_BYTES,
        );
        if (limit < 1) throw new Error("model dependency budget");
        const body = await readRecordedBody(
          reader,
          () => active && !signal.aborted,
          limit,
        );
        if (body.encoding !== "base64" || body.content.length > documentBudget)
          throw new Error("model dependency encoding");
        const bytes = base64Bytes(body.content);
        if (
          !bytes.length ||
          bytes.length > limit ||
          (dep.role === "buffer" &&
            dep.byteLength !== null &&
            bytes.length < dep.byteLength)
        )
          throw new Error("model dependency length");
        const element =
          dep.role === "buffer"
            ? doc.buffers?.[dep.index]
            : doc.images?.[dep.index];
        const raster = dep.role === "image" ? sniffImageFormat(bytes) : null;
        if (
          !element ||
          (dep.role === "image" &&
            raster !== "png" &&
            raster !== "jpeg" &&
            raster !== "webp")
        )
          throw new Error("model dependency format");
        const mime = raster ? `image/${raster}` : "application/octet-stream";
        const uri = `data:${mime};base64,${body.content}`;
        documentBudget -= uri.length;
        if (documentBudget < 0) throw new Error("model dependency budget");
        element.uri = uri;
      }
      signal.throwIfAborted();
      const result = new Blob([JSON.stringify(doc)], {
        type: "model/gltf+json",
      });
      if (result.size > MAX_MODEL_BYTES)
        throw new Error("model dependency budget");
      return result;
    } finally {
      reservation?.release();
      op.cancel();
    }
  }

  async function modelPackage(
    asset: Asset,
    blob: Blob,
  ): Promise<BuiltModelPackage> {
    if (!isModelFormat(asset.format)) throw new Error("not a model");
    const base = [...urls].find(([, id]) => id === asset.id)?.[0];
    const modelBytes = new Uint8Array(await blob.arrayBuffer());
    const details = await modelDetails(asset, blob);
    const depTargets = modelDepUrls.get(asset.id);
    return buildModelPackageZip({
      modelBytes,
      format: asset.format,
      modelFilename: exportName(asset, blob),
      details,
      loadDependency: async (dep) => {
        const href =
          depTargets?.get(dep.id) ??
          (dep.uri ? resolveTargetUrl(base, dep.uri) : null);
        if (!href) return null;
        if (dep.role === "buffer") {
          const buf = recordedBuffers.get(href);
          if (!buf) return null;
          const op = scope.begin();
          const body = await readRecordedBody(
            buf.read,
            () => active && op.isCurrent(),
          );
          if (!body.content) return null;
          if (body.encoding === "base64") {
            const clean = body.content.replace(/\s+/g, "");
            if (clean.length > Math.ceil(MAX_MODEL_BYTES / 3) * 4) return null;
            const bin = atob(clean);
            const out = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
            return out;
          }
          return new TextEncoder().encode(body.content);
        }
        const id = urls.get(href);
        const entry = id === undefined ? undefined : assets.get(id);
        if (entry) {
          const depBlob = await read(entry);
          return new Uint8Array(await depBlob.arrayBuffer());
        }
        if (suppressedImages.has(href) && repeatedDependencyUrls.has(href))
          return null;
        const ambig =
          (suppressedImages.has(href) ? recordedImages.get(href) : undefined) ??
          ambiguousNetwork.get(href);
        if (ambig) {
          const op = scope.begin();
          const body = await readRecordedBody(
            ambig.read,
            () => active && op.isCurrent(),
          );
          if (!body.content) return null;
          if (body.encoding === "base64") {
            const clean = body.content.replace(/\s+/g, "");
            if (clean.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4) return null;
            const bin = atob(clean);
            const out = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
            return out;
          }
          return new TextEncoder().encode(body.content);
        }
        return null;
      },
    });
  }

  async function extractModelTextures(
    asset: Asset,
    blob: Blob,
  ): Promise<ExtractedModelTextureFile[]> {
    if (!isModelFormat(asset.format)) throw new Error("not a model");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return extractEmbeddedModelTextures(bytes, asset.format);
  }

  async function textureDetails(
    asset: Asset,
    blob: Blob,
    signal?: AbortSignal,
  ): Promise<TextureMetadata> {
    if (!isTextureFormat(asset.format)) throw new Error("not a texture");
    if (typeof Worker === "undefined")
      return inspectTexture(
        new Uint8Array(await blob.arrayBuffer()),
        asset.format,
      );
    const op = scope.begin();
    try {
      return await assetWorker.run(
        { operation: "texture.inspect", blob, format: asset.format },
        signal ? AbortSignal.any([op.signal, signal]) : op.signal,
      );
    } finally {
      op.cancel();
    }
  }

  function canDownloadOriginal(asset: Asset): boolean {
    const current = assets.get(asset.id);
    return Boolean(
      active &&
        current &&
        observedUrls.has(asset.id) &&
        canDownloadUnverifiedOriginal(current, observedUrls.get(asset.id)),
    );
  }

  async function downloadOriginal(asset: Asset): Promise<number> {
    const url = observedUrls.get(asset.id);
    if (!url || !canDownloadOriginal(asset)) throw new Error("unavailable");
    return requestImageDownload(url, assets.get(asset.id));
  }

  return {
    start,
    stop,
    dispose: stop,
    scan,
    reload,
    previewSource: ({ id }) => {
      const asset = assets.get(id);
      return active &&
        asset &&
        asset.category !== "model" &&
        !isTextureFormat(asset.format) &&
        !asset.mediaStatus &&
        canPreviewNative(asset)
        ? (observedUrls.get(id) ?? null)
        : null;
    },
    sourceDetails: ({ id }) => {
      const current = assets.get(id);
      if (!active || !current) return null;
      const url = [...urls].find(([, assetId]) => assetId === id)?.[0];
      return assetSourceDetails(
        current,
        url ?? observedUrls.get(id) ?? null,
        networkMeta.get(id),
      );
    },
    canDownloadOriginal,
    downloadOriginal,
    reportDimensions,
    read: readVisible,
    inspectSvg,
    modelDetails,
    modelPackage,
    modelRenderSource,
    extractModelTextures,
    textureDetails,
    budgetSnapshot: () => budget.snapshot(),
  };
}
