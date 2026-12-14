import type { AcquisitionAttempt, Asset, AssetSource } from "../../types/asset";
import type { SequenceSource } from "../../types/image-sequence";
import type { AssetDomContext } from "../../types/semantic";
import { createAssetSessionBudget } from "../runtime/budget";
import { hostPermissionPattern, httpUrl } from "../runtime/http-url";
import { acquireObservedStreamLock } from "../runtime/observed-stream-lock";
import { processingMetrics } from "../runtime/processing-metrics";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { createReadAdmission } from "../runtime/read-admission";
import { parseResourceMetadataList } from "../runtime/resource-metadata";
import {
  createOperationScope,
  SessionOperationError,
  withOperationTimeout,
} from "../runtime/session";
import { markTaskPriority, type TaskPriority } from "../runtime/task-priority";
import { assetWorker, ProcessingError } from "../workers/client";
import { isAdvancedAsset } from "./advanced-format";
import type { AdvancedPreview } from "./advanced-inspection";
import { automaticAdvancedStrategy } from "./advanced-verification";
import { assetTrust, needsPreviewVerification } from "./asset-trust";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import { classifyAssetMimeType } from "./classify";
import { createSvgPipelineFromBytes } from "./content";
import { parseRasterDimensions, type RasterHeaderInfo } from "./dimensions";
import {
  DiscoveryIdentityBudget,
  MAX_DISCOVERY_ASSETS,
} from "./discovery-budget";
import {
  ALL_DISCOVERY_GROUPS,
  allowsDiscoveryClassification,
  discoveryFlags,
  readDiscoveryMask,
} from "./discovery-scope";
import {
  collectDocumentAssets,
  DOM_SCAN_LIMITS,
  type DomImage,
  hasHttpAssetEvidence,
  htmlDocumentUrl,
  isExternalSinglePixel,
  MAX_INLINE_TOTAL,
  parseDomSnapshot,
  parseSuppressedImageUrls,
  parseTextureCandidates,
} from "./dom";
import { exportName } from "./export";
import { extendedFormat } from "./extended-formats";
import {
  eligibleSequenceAsset,
  isSequenceFormat,
  sequenceDimensions,
} from "./image-sequence";
import { isInspectableTabUrl } from "./inspectable-tab";
import {
  MAX_ISOLATED_PREVIEW_BYTES,
  readDiskRasterPreview,
  readIsolatedRasterPreview,
} from "./isolated-raster-preview";
import {
  isKnownLargeRaster,
  streamRasterFormat,
  verifyObservedAssetPreview,
} from "./large-raster";
import { isLocalBlobUrl, MAX_LOCAL_TOTAL } from "./local";
import { isMediaCategory, isMediaUrl } from "./media";
import { assetSourceDetails } from "./metadata";
import { ModelPreviewError } from "./model-preview-failure";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
  isDownloadBlockedByPolicy,
  requestImageDownload,
} from "./native-download";
import { observedResourceChunk } from "./observed-stream";
import { processAdvancedBody } from "./popup-advanced";
import type { PopupInspectionState, PopupSession } from "./popup-state";
import { completeBufferLimitForFormat } from "./processing-policy";
import { detectionKey } from "./quick-detection";
import { quickDownloadKey } from "./quick-download-state";
import { collectObservedUrls } from "./quick-gltf";
import { quickDocumentIdentity, quickMediaSnapshot } from "./quick-observer";
import {
  DISK_RASTER_DETAIL_EDGE,
  DISK_RASTER_THUMBNAIL_EDGE,
  DISK_RASTER_WORKING_BYTES,
  type IsolatedRasterPreview,
} from "./raster-preview-policy";
import {
  assetFilename,
  canReadAsset,
  isNonAssetMime,
  MAX_ASSET_BYTES,
  MAX_TEXTURE_BUFFER_BYTES,
  maxBytesForFormat,
} from "./resource";
import {
  describeRead,
  hasHostPermission,
  processFetchedResult,
  processObservedBlobModel,
  processObservedResult,
  readAuthorizedImage,
  readDataImage,
  readObservedResource,
} from "./resource-reader";
import {
  classifyAssetsSemantically,
  semanticClassificationKey,
} from "./semantic-classify";
import { isRasterFormat } from "./signatures";
import { SVG_VISUAL_PROPERTIES } from "./svg/styles";
import {
  SVG_BUDGETS,
  type SvgDiagnostic,
  type SvgPipelineResult,
  SvgStageError,
} from "./svg/types";
import {
  classifySemanticTextureRole,
  roleFromModelUsage,
} from "./texture-classification";
import { canAutoThumbnail } from "./thumbnail-policy";
import { createVerificationProgressStore } from "./verification-progress";
import { createVerificationScheduler } from "./verification-scheduler";

export { isInspectableTabUrl } from "./inspectable-tab";
export type { PopupInspectionState, PopupSession } from "./popup-state";

// Leave four chunks of the existing 32 MiB pending budget for browser
// transfer and conversion. The default complete-body path keeps its cap.
export const MAX_WEBSITE_GLB_PREVIEW_BYTES = 28 * BINARY_CHUNK_BYTES;

type AssetReadResult = {
  blob: Blob;
  svg?: SvgPipelineResult;
  fontFace?: Asset["fontFace"];
  advancedMetadata?: Asset["advancedMetadata"];
  modelPreview?: Extract<AdvancedPreview, { kind: "model" }>;
};

export function createPopupSession(
  onChange: (state: PopupInspectionState) => void,
): PopupSession {
  let activeTabId: number | null = null;
  let activeOrigin: string | null = null;
  let activeDocumentId: string | null = null;
  let nextId = 0;
  let documentScope: QuickDocumentScope | null = null;
  const sourceIdentities = new Map<number, string>();
  const suppressedImages = new Set<string>();
  // Negative response evidence is independent of image pixel heuristics.
  const rejectedResourceUrls = new Set<string>();
  const discoveryIdentities = new DiscoveryIdentityBudget();

  const scope = createOperationScope();
  const budget = createAssetSessionBudget();
  const readAdmission = createReadAdmission(budget);
  const verificationProgress = createVerificationProgressStore();

  const assets = new Map<number, Asset>();
  const readers = new Map<number, () => Promise<AssetReadResult>>();
  // Keep relationship metadata separate from the accounted source byte cache.
  const modelTextures = new Map<
    number,
    {
      source: WeakRef<Blob>;
      usages: NonNullable<Asset["textureUsage"]>;
      external: Map<number, string>;
      children: Map<number, number>;
    }
  >();
  const thumbnailSources = new Map<number, WeakRef<Blob>>();
  const sequenceEvidence = new Map<number, Omit<SequenceSource, "asset">>();
  const domContexts = new Map<number, AssetDomContext>();
  const decodedFrames = new WeakMap<Blob, { width: number; height: number }>();
  const automaticReaders = new Map<
    number,
    (signal: AbortSignal) => Promise<AssetReadResult>
  >();
  const readCache = new Map<number, Promise<AssetReadResult>>();
  const svgPipelines = new Map<number, SvgPipelineResult>();
  const permissionOrigins = new Map<number, string>();
  const glbSources = new Map<number, string>();
  const glbInspections = new Map<
    number,
    {
      sourceBytes: number;
      details: import("../../types/model").ModelDetails;
      revision: Asset["revision"];
    }
  >();
  const automaticAdvancedInspections = new Map<number, Promise<unknown>>();
  const thumbnailClaims = new Set<number>();
  // Render-only geometry from an inspected immutable response. Its bytes are
  // accounted in the same session LRU, never available as an original export.
  const glbPreviewGeometry = new Map<
    number,
    { blob: Blob; revision: Asset["revision"] }
  >();
  const observedHttp = new Map<number, { url: string; dom: boolean }>();
  const previewVerificationAttempts = new Set<number>();
  const previewVerifications = new Map<number, Promise<Asset | undefined>>();
  let discoveryLimitReached = false;
  let linkObservedModelTextures: (() => boolean) | undefined;

  let state: PopupInspectionState = {
    assets: [],
    host: "",
    supported: true,
    scanned: false,
    error: null,
    discoveryLimitReached: false,
  };

  let previousSemanticKeys: string[] = [];

  function refreshSemanticClassifications() {
    if (assets.size === 0) {
      previousSemanticKeys = [];
      return;
    }
    const inputs = [...assets.values()].map((asset) => {
      const identity = sourceIdentities.get(asset.id);
      const url = identity?.startsWith("resource:")
        ? identity.slice("resource:".length)
        : undefined;
      const domContext = domContexts.get(asset.id);
      return {
        asset,
        ...(url ? { url } : {}),
        ...(domContext ? { domContext } : {}),
      };
    });
    const keys = inputs.map(semanticClassificationKey);
    if (
      keys.length === previousSemanticKeys.length &&
      keys.every((key, index) => key === previousSemanticKeys[index])
    )
      return;
    const classified = classifyAssetsSemantically(inputs);
    previousSemanticKeys = keys;
    for (const [id, item] of assets) {
      const semantic = classified.get(id);
      const meaningful =
        semantic &&
        (semantic.isTexture ||
          semantic.evidence.length > 0 ||
          semantic.roles.some((r) => r !== "image"));
      const nextSemantic = meaningful ? semantic : undefined;
      const textureRole =
        semantic?.isTexture || item.textureUsage?.length
          ? item.textureRole
          : undefined;
      if (
        JSON.stringify(item.semantic) === JSON.stringify(nextSemantic) &&
        item.textureRole === textureRole
      )
        continue;
      const { semantic: _old, textureRole: _role, ...rest } = item;
      assets.set(id, {
        ...rest,
        ...(nextSemantic ? { semantic: nextSemantic } : {}),
        ...(textureRole ? { textureRole } : {}),
      });
    }
  }

  function emit(next: Partial<PopupInspectionState>) {
    const finish = processingMetrics.start("publish");
    if (next.assets) {
      if (modelTextures.size) {
        linkObservedModelTextures?.();
        refreshTextureUsages();
      }
      refreshSemanticClassifications();
      next = { ...next, assets: [...assets.values()] };
    }
    state = { ...state, ...next, discoveryLimitReached };
    onChange(state);
    finish();
  }

  function refreshTextureUsages() {
    const byAsset = new Map<number, NonNullable<Asset["textureUsage"]>>();
    const byUrl = new Map<string, number>();
    for (const [id, identity] of sourceIdentities) {
      const item = assets.get(id);
      if (
        item?.category === "image" &&
        ["png", "jpeg", "webp", "ktx2"].includes(item.format) &&
        identity.startsWith("resource:")
      ) {
        const url = httpUrl(identity.slice("resource:".length));
        if (url) byUrl.set(url.href, id);
      }
    }
    for (const [modelId, evidence] of modelTextures) {
      if (!assets.has(modelId)) continue;
      for (const usage of evidence.usages) {
        const external = evidence.external.get(usage.imageIndex);
        const id =
          evidence.children.get(usage.imageIndex) ??
          (external ? byUrl.get(external) : undefined);
        if (id === undefined || !assets.has(id)) continue;
        const list = byAsset.get(id) ?? [];
        if (list.length < 128) list.push(usage);
        byAsset.set(id, list);
      }
    }
    for (const [id, item] of assets) {
      const usage = byAsset.get(id);
      const modelRole = roleFromModelUsage(usage);
      const nextRole = modelRole ?? item.textureRole;
      if (
        JSON.stringify(item.textureUsage) === JSON.stringify(usage) &&
        item.textureRole === nextRole
      )
        continue;
      const { textureUsage: _old, ...rest } = item;
      assets.set(id, {
        ...rest,
        ...(usage ? { textureUsage: usage } : {}),
        ...(nextRole ? { textureRole: nextRole } : {}),
      });
    }
  }

  function embeddedReader(
    modelId: number,
    id: number,
    imageIndex: number,
    source: WeakRef<Blob>,
    format: "glb" | "gltf",
    mimeType: string,
    byteLength: number,
  ) {
    return async (): Promise<AssetReadResult> => {
      const op = scope.begin();
      try {
        const document = documentScope;
        if (!document) throw new Error("unavailable");
        await assertCurrentDocument(document, op.signal);
        const cached = readCache.get(modelId);
        const parent = cached ? await cached : undefined;
        if (
          !parent ||
          parent.blob !== source.deref() ||
          modelTextures.get(modelId)?.source !== source
        )
          throw new Error("unavailable");
        const blob = await assetWorker.run(
          {
            operation: "model.texture",
            blob: parent.blob,
            format,
            imageIndex,
          },
          op.signal,
        );
        await assertCurrentDocument(document, op.signal);
        if (
          !assets.has(id) ||
          modelTextures.get(modelId)?.source !== source ||
          blob.type !== mimeType ||
          blob.size !== byteLength
        )
          throw new Error("unavailable");
        if (mimeType === "image/ktx2") {
          const details = await assetWorker.run(
            { operation: "texture.inspect", blob, format: "ktx2" },
            op.signal,
          );
          await assertCurrentDocument(document, op.signal);
          if (!assets.has(id) || modelTextures.get(modelId)?.source !== source)
            throw new Error("unavailable");
          return {
            blob,
            advancedMetadata: {
              kind: "texture",
              width: details.width,
              height: details.height,
              coverage: details.validationStatus,
            },
          };
        }
        return { blob };
      } finally {
        op.cancel();
      }
    };
  }

  function registerModelTextures(asset: Asset, result: AssetReadResult) {
    const preview = result.modelPreview;
    if (!preview) return;
    const previous = modelTextures.get(asset.id);
    if (previous?.source.deref() === result.blob) return;
    if (previous) {
      for (const id of previous.children.values()) suppressImage("", id, false);
    }
    const usages = (preview.details.textureUsages ?? []).map((usage) => ({
      ...usage,
      modelAssetId: asset.id,
      modelName: asset.name,
    }));
    const external = new Map<number, string>();
    const identity = sourceIdentities.get(asset.id);
    const base = identity?.startsWith("resource:")
      ? httpUrl(identity.slice("resource:".length))
      : null;
    for (const dependency of preview.dependencies ?? []) {
      if (
        !base ||
        dependency.role !== "image" ||
        !usages.some((usage) => usage.imageIndex === dependency.index)
      )
        continue;
      try {
        const url = httpUrl(new URL(dependency.uri, base).href);
        if (url) external.set(dependency.index, url.href);
      } catch {}
    }
    const children = new Map<number, number>();
    const source = new WeakRef(result.blob);
    modelTextures.set(asset.id, { source, usages, external, children });
    if (!readCache.has(asset.id)) return;
    for (const texture of preview.details.embeddedTextures) {
      if (!usages.some((usage) => usage.imageIndex === texture.index)) continue;
      const classification = classifyAssetMimeType(texture.mimeType);
      const maxEmbeddedBytes =
        classification?.format === "ktx2"
          ? MAX_TEXTURE_BUFFER_BYTES
          : MAX_ASSET_BYTES;
      if (
        !classification ||
        !["png", "jpeg", "webp", "ktx2"].includes(classification.format) ||
        texture.byteLength <= 0 ||
        texture.byteLength > maxEmbeddedBytes
      )
        continue;
      if (assets.size >= MAX_DISCOVERY_ASSETS) {
        discoveryLimitReached = true;
        break;
      }
      const id = ++nextId;
      const imageIndex = texture.index;
      const child: Asset = {
        ...classification,
        id,
        name: texture.name,
        size: texture.byteLength,
        ...(texture.width && texture.height
          ? { dimensions: { width: texture.width, height: texture.height } }
          : {}),
        readable: true,
        formatConfidence: "inferred",
        sources: ["file"],
        embeddedTexture: { modelAssetId: asset.id, imageIndex },
      };
      children.set(imageIndex, id);
      assets.set(id, child);
      sourceIdentities.set(id, `embedded:${asset.id}:${imageIndex}`);
      readers.set(
        id,
        embeddedReader(
          asset.id,
          id,
          imageIndex,
          source,
          preview.format,
          texture.mimeType,
          texture.byteLength,
        ),
      );
    }
  }

  function recordAttempt(id: number, attempt: AcquisitionAttempt) {
    const asset = assets.get(id);
    const identity = sourceIdentities.get(id);
    if (
      asset?.format === "unknown" &&
      identity?.startsWith("resource:") &&
      attempt.httpStatus === 200 &&
      isNonAssetMime(attempt.mime ?? "")
    ) {
      const url = identity.slice("resource:".length);
      rejectedResourceUrls.add(url);
      if (suppressImage(url, id, false)) emit({ assets: [...assets.values()] });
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

  function clear() {
    scope.invalidate();
    verificationProgress.clear();
    activeDocumentId = null;
    documentScope = null;
    sourceIdentities.clear();
    suppressedImages.clear();
    rejectedResourceUrls.clear();
    discoveryIdentities.clear();
    budget.clear();
    assets.clear();
    modelTextures.clear();
    linkObservedModelTextures = undefined;
    readers.clear();
    automaticReaders.clear();
    sequenceEvidence.clear();
    domContexts.clear();
    thumbnailSources.clear();
    readCache.clear();
    svgPipelines.clear();
    permissionOrigins.clear();
    observedHttp.clear();
    glbSources.clear();
    glbInspections.clear();
    automaticAdvancedInspections.clear();
    thumbnailClaims.clear();
    glbPreviewGeometry.clear();
    previewVerificationAttempts.clear();
    previewVerifications.clear();
    discoveryLimitReached = false;
    emit({
      assets: [],
      scanned: false,
      error: null,
      skippedCrossOriginFrames: 0,
      scanTruncated: false,
      discoveryScanning: false,
    });
  }

  function suppressImage(url: string, id?: number, remember = true): boolean {
    if (remember && suppressedImages.size < 1000) suppressedImages.add(url);
    if (id === undefined || !assets.has(id)) return false;
    assets.delete(id);
    sourceIdentities.delete(id);
    readers.delete(id);
    automaticReaders.delete(id);
    sequenceEvidence.delete(id);
    domContexts.delete(id);
    thumbnailSources.delete(id);
    readCache.delete(id);
    svgPipelines.delete(id);
    permissionOrigins.delete(id);
    observedHttp.delete(id);
    glbSources.delete(id);
    glbInspections.delete(id);
    automaticAdvancedInspections.delete(id);
    thumbnailClaims.delete(id);
    budget.evict(`glb-preview:${id}`);
    glbPreviewGeometry.delete(id);
    previewVerificationAttempts.delete(id);
    previewVerifications.delete(id);
    budget.evict(`popup:${id}`);
    return true;
  }

  function onTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) {
    if (
      tabId === activeTabId &&
      (changeInfo.url || changeInfo.status === "loading")
    ) {
      clear();
    }
  }

  function onTabRemoved(tabId: number) {
    if (tabId === activeTabId) {
      activeTabId = null;
      activeOrigin = null;
      clear();
    }
  }

  chrome.tabs.onUpdated.addListener(onTabUpdated);
  chrome.tabs.onRemoved.addListener(onTabRemoved);

  async function getTabHost(expectedTabId?: number) {
    const op = scope.begin();
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (
      !op.isCurrent() ||
      (expectedTabId !== undefined && tab?.id !== expectedTabId)
    ) {
      return { host: "", supported: false };
    }
    const check = isInspectableTabUrl(tab?.url);
    activeTabId = tab?.id ?? null;
    activeOrigin = check.origin;
    emit({ host: check.host, supported: check.supported });
    return { host: check.host, supported: check.supported };
  }

  async function inspect(external = false, expectedTabId?: number) {
    clear();
    const op = scope.begin();
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!op.isCurrent()) return;
    const tabId = tab?.id;
    if (expectedTabId !== undefined && expectedTabId !== tabId) return;
    const check = isInspectableTabUrl(tab?.url);
    activeTabId = tabId ?? null;
    activeOrigin = check.origin;
    if (tabId === undefined || !check.supported || !check.origin) {
      emit({
        assets: [],
        host: check.host,
        supported: false,
        scanned: true,
        error: null,
      });
      return;
    }

    const origin = check.origin;
    try {
      const mask = external
        ? await readDiscoveryMask(tabId)
        : ALL_DISCOVERY_GROUPS;
      if (!op.isCurrent()) return;
      const selected = discoveryFlags(mask);
      const results = await withOperationTimeout(
        chrome.scripting.executeScript({
          target: { tabId },
          func: collectDocumentAssets,
          args: [
            [...SVG_VISUAL_PROPERTIES],
            DOM_SCAN_LIMITS,
            external,
            external,
            selected,
            true,
          ],
        }),
        10000,
        op.signal,
      );
      if (!op.isCurrent()) return;
      const rawResult = results[0]?.result as
        | Record<string, unknown>
        | undefined;
      if (rawResult?.origin && rawResult.origin !== check.origin) {
        throw new Error("unavailable");
      }
      const documentId = results[0]?.documentId ?? null;
      activeDocumentId = documentId;
      if (
        tab &&
        documentId &&
        typeof rawResult?.generation === "string" &&
        typeof rawResult.href === "string" &&
        rawResult.href === tab.url
      ) {
        documentScope = {
          tabId,
          windowId: tab.windowId,
          documentId,
          origin,
          href: rawResult.href,
          generation: rawResult.generation,
        };
      }
      const target = documentId
        ? { tabId, documentIds: [documentId] }
        : { tabId };
      const snapshot = parseDomSnapshot(rawResult);
      if (snapshot.discoveryTruncated) discoveryLimitReached = true;
      const documentUrl = htmlDocumentUrl(
        rawResult?.href,
        rawResult?.documentMime,
      );
      for (const url of parseSuppressedImageUrls(
        rawResult?.suppressedImageUrls,
        origin,
      )) {
        suppressImage(url);
      }
      if (!op.isCurrent()) return;
      const observed = new Set<string>();
      for (const item of snapshot.urls) {
        if (discoveryIdentities.admit(item.url)) observed.add(item.url);
      }
      const urls = new Map<string, number>();
      let inlineBytes = 0;
      let localBytes = 0;

      const mergeSources = (asset: Asset, sources: AssetSource[]) => [
        ...new Set([...asset.sources, ...sources]),
      ];

      function registerAdvancedReader(asset: Asset, url: string) {
        const id = asset.id;
        const sameOrigin = new URL(url).origin === origin;
        // Admit only explicitly observed sources in the current scan scope.
        if (
          asset.format === "glb" &&
          observed.has(url) &&
          (sameOrigin || external)
        )
          glbSources.set(id, url);
        const readAdvanced = async (
          limit: number,
          signal: AbortSignal,
          automatic = false,
        ) => {
          if (
            !op.isCurrent() ||
            activeTabId !== tabId ||
            activeDocumentId !== documentId
          )
            throw new Error("unavailable");
          let body: {
            body?: string;
            mime?: string;
            reason?: string;
            status?: number;
            size?: number;
            observedSize?: number;
          } | null = null;
          let readStrategy: AcquisitionAttempt["strategy"] = "page_cors";
          let readPermission: AcquisitionAttempt["permission"] | undefined;
          if (!body) {
            // Only page-observed URLs may use bounded credentialless CORS or
            // an explicitly granted optional host permission.
            // The view-owned thumbnail lane supplies its separate 5 MiB cap.
            if (!observed.has(url) || (!sameOrigin && !external))
              throw new Error("unavailable");
            signal.throwIfAborted();
            const permission = permissionOrigins.get(id);
            if (
              permission &&
              !automatic &&
              (await hasHostPermission(permission))
            ) {
              const [currentTab] = await chrome.tabs.query({
                active: true,
                currentWindow: true,
              });
              if (
                !op.isCurrent() ||
                currentTab?.id !== tabId ||
                isInspectableTabUrl(currentTab.url).origin !== origin
              ) {
                throw new Error("unavailable");
              }
              body = await readObservedResource(
                url,
                limit,
                location.origin,
                true,
                signal,
              );
              readStrategy = "extension_host";
              readPermission = "granted";
            } else {
              // The injected reader has its own network deadline. Wait for it
              // to settle even if this card is cancelled while it is running.
              const response = await withOperationTimeout(
                chrome.scripting.executeScript({
                  target,
                  func: readObservedResource,
                  args: [url, limit, origin, !sameOrigin && external],
                }),
                12_000,
                op.signal,
              );
              body = response[0]?.result ?? null;
              readStrategy = "page_cors";
              if (permission) readPermission = "unavailable";
            }
          }
          signal.throwIfAborted();
          if (!op.isCurrent()) throw new Error("unavailable");
          if (!body?.body) {
            recordAttempt(
              id,
              describeRead(
                readStrategy,
                "unavailable",
                {
                  mime: body?.mime,
                  status: body?.status,
                  size: body?.observedSize ?? body?.size,
                },
                readPermission,
              ),
            );
            return processFetchedResult(body ?? {});
          }
          return processAdvancedBody({
            body: body.body,
            mime: body.mime,
            format: asset.format,
            fontCandidate: asset.category === "font",
            limit,
            url,
            signal,
            onRejectedMime: () =>
              recordAttempt(
                id,
                describeRead(readStrategy, "rejected", body, readPermission),
              ),
            onAcceptedBytes: (byteLength) => {
              verificationProgress.acquired(id);
              recordAttempt(
                id,
                describeRead(
                  readStrategy,
                  "available",
                  { mime: body.mime, status: body.status, size: byteLength },
                  readPermission,
                ),
              );
            },
          });
        };
        readers.set(id, () =>
          readAdvanced(maxBytesForFormat(asset.format), op.signal),
        );
        if (observed.has(url)) {
          const autoLimit = completeBufferLimitForFormat(asset.format);
          automaticReaders.set(id, (signal) =>
            readAdvanced(autoLimit, signal, true),
          );
        }
      }

      function registerImage(item: DomImage, modelLinked = false): boolean {
        if (item.url === documentUrl)
          return suppressImage(item.url, urls.get(item.url));
        if (rejectedResourceUrls.has(item.url)) return false;
        const classification = item.classification;
        const advanced = classification && isAdvancedAsset(classification);
        const font = classification?.category === "font";
        const sameOriginCandidate = new URL(item.url).origin === origin;
        if (
          item.declaredImage &&
          (!selected.images || advanced || isMediaUrl(new URL(item.url)))
        )
          return false;
        if (
          advanced &&
          (!documentId ||
            (!sameOriginCandidate && !external) ||
            !observed.has(item.url))
        )
          return false;
        if (!advanced) {
          if (isExternalSinglePixel(item.url, origin, item.dimensions)) {
            return suppressImage(item.url, urls.get(item.url));
          }
          if (item.dimensions) suppressedImages.delete(item.url);
          if (suppressedImages.has(item.url)) return false;
        }
        if (
          !allowsDiscoveryClassification(mask, classification) &&
          !(selected.models && modelLinked)
        )
          return false;
        if (classification && isMediaCategory(classification.category))
          return false;
        const observedSize = item.observedSize;
        const itemSources: AssetSource[] = observed.has(item.url)
          ? [...(item.sources ?? [item.source])]
          : [];
        const existingId = urls.get(item.url);
        const existing =
          existingId === undefined ? undefined : assets.get(existingId);
        if (existing) {
          const { declaredImage, ...previous } = existing;
          const next: Asset = {
            ...previous,
            ...(declaredImage && item.declaredImage
              ? { declaredImage: { ...declaredImage, ...item.declaredImage } }
              : {}),
            ...(item.dimensions && !existing.dimensions
              ? { dimensions: item.dimensions }
              : {}),
            ...(observedSize ? { observedSize } : {}),
            ...(classification &&
            existing.format === "unknown" &&
            existing.status === undefined
              ? {
                  ...classification,
                  name: assetFilename(new URL(item.url), classification.format),
                  formatConfidence: "inferred" as const,
                }
              : {}),
            sources: mergeSources(existing, itemSources),
          };
          if (observed.has(item.url)) {
            const entry = observedHttp.get(existing.id);
            if (external && !entry?.dom) {
              observedHttp.set(existing.id, { url: item.url, dom: true });
              if (new URL(item.url).origin !== origin) {
                const pattern = hostPermissionPattern(item.url);
                if (pattern) permissionOrigins.set(existing.id, pattern);
              }
            }
          }
          let contextChanged = false;
          if (item.domContext && !domContexts.has(next.id)) {
            domContexts.set(next.id, item.domContext);
            contextChanged = true;
          }
          if (JSON.stringify(next) === JSON.stringify(existing))
            return contextChanged;
          assets.set(existing.id, next);
          if (
            font &&
            next.category === "font" &&
            (existing.category !== "font" ||
              (observed.has(item.url) && !automaticReaders.has(next.id)))
          )
            registerAdvancedReader(next, item.url);
          return true;
        }
        if (
          !font &&
          !hasHttpAssetEvidence(
            item.url,
            origin,
            classification?.format,
            item.dimensions,
            observedSize,
          )
        )
          return false;
        if (
          assets.size >= MAX_DISCOVERY_ASSETS ||
          !discoveryIdentities.admit(item.url)
        ) {
          discoveryLimitReached = true;
          return false;
        }
        let sameOrigin = false;
        try {
          sameOrigin = new URL(item.url).origin === check.origin;
        } catch {
          sameOrigin = false;
        }
        const id = ++nextId;
        const assetFormat = classification?.format ?? "unknown";
        const domContextText = item.domContext
          ? [
              item.domContext.alt,
              item.domContext.title,
              item.domContext.ariaLabel,
              item.domContext.caption,
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined;
        const textureRole = classifySemanticTextureRole({
          format: assetFormat,
          url: item.url,
          contextText: domContextText || undefined,
        });
        const asset: Asset = {
          ...(classification ?? { format: "unknown", category: "image" }),
          id,
          name: assetFilename(new URL(item.url), assetFormat),
          ...(classification ? { formatConfidence: "inferred" as const } : {}),
          ...(textureRole ? { textureRole } : {}),
          size: null,
          ...(observedSize ? { observedSize } : {}),
          ...(advanced &&
          !font &&
          !sameOrigin &&
          external &&
          observed.has(item.url)
            ? { observedCdnAdvanced: true as const }
            : {}),
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
          ...(item.declaredImage ? { declaredImage: item.declaredImage } : {}),
          readable: sameOrigin || external,
          sources: itemSources,
        };
        urls.set(item.url, id);
        sourceIdentities.set(id, `resource:${item.url}`);
        if (item.domContext) domContexts.set(id, item.domContext);
        assets.set(id, asset);
        if (external && observed.has(item.url)) {
          observedHttp.set(id, {
            url: item.url,
            dom: observed.has(item.url),
          });
        }
        const imageHost =
          !sameOrigin && external ? hostPermissionPattern(item.url) : null;
        if (imageHost && observed.has(item.url))
          permissionOrigins.set(id, imageHost);
        if (advanced) {
          registerAdvancedReader(asset, item.url);
          return true;
        }
        if (sameOrigin || external) {
          const targetTabId = tabId;
          const targetDocId = documentId;
          const targetUrl = item.url;
          readers.set(id, async () => {
            if (
              !op.isCurrent() ||
              activeTabId !== targetTabId ||
              activeDocumentId !== targetDocId
            ) {
              throw new Error("unavailable");
            }
            // Network-only candidates must not trigger a new request.
            if (!observed.has(targetUrl)) {
              return processFetchedResult({});
            }
            // Prefer existing grants to a known-unnecessary page CORS read.
            const permission = permissionOrigins.get(id);
            if (
              permission &&
              !extendedFormat(assets.get(id)?.format ?? asset.format) &&
              (await hasHostPermission(permission))
            ) {
              const [currentTab] = await chrome.tabs.query({
                active: true,
                currentWindow: true,
              });
              if (
                !op.isCurrent() ||
                currentTab?.id !== targetTabId ||
                isInspectableTabUrl(currentTab.url).origin !== origin
              ) {
                throw new Error("unavailable");
              }
              const fetched = await readAuthorizedImage(
                targetUrl,
                permission,
                op.signal,
                (attempt) => {
                  if (op.isCurrent()) recordAttempt(id, attempt);
                },
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              return fetched;
            }
            const res = await withOperationTimeout(
              chrome.scripting.executeScript({
                target,
                func: readObservedResource,
                args: [targetUrl, MAX_ASSET_BYTES, origin, external],
              }),
              10000,
              op.signal,
            );
            if (!op.isCurrent()) throw new Error("unavailable");
            const data = res[0]?.result;
            let outcome: AcquisitionAttempt["outcome"] = "unavailable";
            try {
              const result = await processObservedResult(
                data ?? {},
                assets.get(id)?.format ?? asset.format,
              );
              outcome = "available";
              return result;
            } catch (error) {
              if (data?.body) outcome = "rejected";
              throw error;
            } finally {
              recordAttempt(
                id,
                describeRead(
                  "page_cors",
                  outcome,
                  data,
                  permission ? "unavailable" : undefined,
                ),
              );
            }
          });
        }
        return true;
      }
      for (const item of snapshot.urls) registerImage(item);

      const textureCandidates = new Map<string, DomImage>();
      let textureCandidateChars = 0;
      function retainTextureCandidates(value: unknown) {
        if (!external || !selected.models) return;
        for (const item of parseTextureCandidates(value)) {
          if (!textureCandidates.has(item.url)) {
            if (
              textureCandidates.size >= 100 ||
              textureCandidateChars + item.url.length > 262144
            )
              continue;
            textureCandidateChars += item.url.length;
          }
          textureCandidates.set(item.url, item);
        }
      }
      retainTextureCandidates(rawResult?.textureCandidates);
      linkObservedModelTextures = () => {
        if (!external || !documentScope || !op.isCurrent()) return false;
        let changed = false;
        for (const evidence of modelTextures.values()) {
          for (const url of evidence.external.values()) {
            const item = textureCandidates.get(url);
            if (!item || suppressedImages.has(url)) continue;
            if (!discoveryIdentities.admit(url)) {
              if (!discoveryLimitReached) changed = true;
              discoveryLimitReached = true;
              continue;
            }
            observed.add(url);
            if (registerImage(item, true)) changed = true;
          }
        }
        return changed;
      };

      // Poll only metadata retained by the existing opt-in isolated observer.
      // Keep IDs, cached reads, selections and download history intact.
      async function pollObservedAssets() {
        if (!op.isCurrent() || !external) return;
        try {
          const response = await withOperationTimeout(
            chrome.scripting.executeScript({
              target,
              func: quickMediaSnapshot,
              args: [
                origin,
                [...new Set([...urls.keys(), ...observed])].slice(
                  0,
                  MAX_DISCOVERY_ASSETS,
                ),
              ],
            }),
            5000,
            op.signal,
          );
          if (!op.isCurrent()) return;
          const result = response[0]?.result;
          if (
            documentScope &&
            (!result ||
              result.generation !== documentScope.generation ||
              result.href !== documentScope.href)
          ) {
            clear();
            return;
          }
          if (!result) return;
          if (result.origin !== origin) return;
          const live = parseDomSnapshot(result);
          const limited =
            result.limitReached === true || live.discoveryTruncated === true;
          const discoveryScanning = result.scanning === true;
          let changed =
            (limited && !discoveryLimitReached) ||
            discoveryScanning !== (state.discoveryScanning ?? false);
          if (limited) discoveryLimitReached = true;
          for (const url of parseSuppressedImageUrls(
            result.suppressedImageUrls,
            origin,
          )) {
            observed.delete(url);
            if (suppressImage(url, urls.get(url))) changed = true;
          }
          for (const item of live.urls) {
            if (!discoveryIdentities.admit(item.url)) {
              if (!discoveryLimitReached) changed = true;
              discoveryLimitReached = true;
              continue;
            }
            observed.add(item.url);
            if (registerImage(item)) changed = true;
          }
          for (const item of parseResourceMetadataList(result.sizeUpdates)) {
            const id = urls.get(item.url);
            const asset = id === undefined ? undefined : assets.get(id);
            if (
              !asset &&
              item.observedSize &&
              observed.has(item.url) &&
              !suppressedImages.has(item.url) &&
              !rejectedResourceUrls.has(item.url)
            ) {
              const original =
                live.urls.find((entry) => entry.url === item.url) ??
                snapshot.urls.find((entry) => entry.url === item.url);
              if (
                original &&
                registerImage({ ...original, observedSize: item.observedSize })
              )
                changed = true;
            }
            if (
              asset &&
              item.observedSize &&
              asset.observedSize !== item.observedSize
            ) {
              assets.set(asset.id, {
                ...asset,
                observedSize: item.observedSize,
              });
              changed = true;
            }
          }
          retainTextureCandidates(result.textureCandidates);
          if (linkObservedModelTextures?.()) changed = true;
          if (changed)
            emit({ assets: [...assets.values()], discoveryScanning });
          if (documentScope) verificationScheduler.wake();
        } catch {
          // The observer may expire or the inspected document may navigate.
        }
        if (op.isCurrent())
          op.setTimeout(() => void pollObservedAssets(), 2000);
      }
      if (external) op.setTimeout(() => void pollObservedAssets(), 2000);

      // Verification is independent of mounted cards and Safe/category filters.
      // The heavy lane uses existing bounded complete reads or GLB staging;
      // neither path creates a rendering context.
      const verificationScheduler = createVerificationScheduler(
        op,
        (lane, attempted) =>
          [...assets.values()].find((item) => {
            if (
              attempted.has(item.id) ||
              thumbnailClaims.has(item.id) ||
              assetTrust(item) !== "unverified" ||
              item.status !== undefined ||
              (!item.embeddedTexture && !observedHttp.get(item.id)?.dom) ||
              !readers.has(item.id) ||
              readCache.has(item.id)
            )
              return false;
            if (item.embeddedTexture)
              return (
                lane === "heavy" &&
                canReadAsset(item) &&
                !isDownloadBlockedByPolicy(item) &&
                readCache.has(item.embeddedTexture.modelAssetId)
              );
            if (lane === "font")
              return (
                item.category === "font" &&
                canAutoThumbnail(item) &&
                automaticReaders.has(item.id)
              );
            if (isAdvancedAsset(item)) {
              return (
                lane === "heavy" &&
                automaticReaders.has(item.id) &&
                automaticAdvancedStrategy(item, glbSources.has(item.id)) !==
                  null
              );
            }
            return (
              (lane === "heavy") === isKnownLargeRaster(item) &&
              !previewVerificationAttempts.has(item.id) &&
              canReadAsset(item) &&
              canPreviewNative(item) &&
              needsPreviewVerification(item)
            );
          }),
        async (lane, candidate) => {
          if (!op.isCurrent() || !documentScope || !external) return;
          if (candidate.embeddedTexture) {
            await readEntry(candidate, undefined, "automatic");
            return;
          }
          if (lane === "raster" || !isAdvancedAsset(candidate)) {
            await verifyPreview(candidate, "automatic");
            return;
          }
          const automatic = automaticReaders.get(candidate.id);
          if (!automatic) return;
          try {
            await assertCurrentDocument(documentScope, op.signal);
          } catch (error) {
            if (
              error instanceof SessionOperationError &&
              error.reason === "timeout"
            )
              return "retry";
            const latest = assets.get(candidate.id);
            if (op.isCurrent() && latest && latest.status === undefined) {
              assets.set(latest.id, {
                ...latest,
                status: "source_unavailable",
              });
              emit({ assets: [...assets.values()] });
            }
            throw error;
          }
          const latest = assets.get(candidate.id);
          if (
            !latest ||
            latest.status !== undefined ||
            latest.advancedThumbnailStatus ||
            thumbnailClaims.has(candidate.id) ||
            readCache.has(candidate.id)
          )
            return;
          const strategy = automaticAdvancedStrategy(
            latest,
            glbSources.has(latest.id),
          );
          // Fonts keep their existing bounded lane.
          if (lane === "font") {
            await readEntry(latest, automatic, "automatic");
            return;
          }
          if (!strategy) return;
          if (strategy === "complete") {
            try {
              const pending = readEntry(latest, automatic, "automatic");
              automaticAdvancedInspections.set(latest.id, pending);
              try {
                await pending;
              } finally {
                if (automaticAdvancedInspections.get(latest.id) === pending)
                  automaticAdvancedInspections.delete(latest.id);
              }
              return;
            } catch (error) {
              // Only an acquisition-size failure can select streaming, not a
              // payload/permission denial or a session admission failure.
              if (
                latest.format !== "glb" ||
                !glbSources.has(latest.id) ||
                !(error instanceof SvgStageError) ||
                error.diagnostic.reason !== "response_oversize"
              )
                throw error;
            }
          }
          const streamCandidate = assets.get(latest.id);
          if (
            !op.isCurrent() ||
            !streamCandidate ||
            isDownloadBlockedByPolicy(streamCandidate)
          )
            return;
          const pending = inspectLargeGlb(
            streamCandidate,
            op.signal,
            "automatic",
          );
          automaticAdvancedInspections.set(streamCandidate.id, pending);
          try {
            await pending;
          } finally {
            if (
              automaticAdvancedInspections.get(streamCandidate.id) === pending
            )
              automaticAdvancedInspections.delete(streamCandidate.id);
          }
        },
        (candidate) => {
          const latest = assets.get(candidate.id);
          if (op.isCurrent() && latest && latest.status === undefined) {
            assets.set(latest.id, {
              ...latest,
              status: "source_unavailable",
            });
            emit({ assets: [...assets.values()] });
          }
        },
      );

      for (const item of snapshot.locals) {
        if (item.modelReference ? !selected.models : !selected.images) continue;
        const existingId = urls.get(item.url);
        const existing =
          existingId === undefined ? undefined : assets.get(existingId);
        if (existing) {
          if (item.domContext && !domContexts.has(existing.id)) {
            domContexts.set(existing.id, item.domContext);
          }
          assets.set(existing.id, {
            ...existing,
            ...(item.dimensions && !existing.dimensions
              ? { dimensions: item.dimensions }
              : {}),
            sources: mergeSources(existing, item.sources ?? [item.source]),
          });
          continue;
        }
        if (assets.size >= MAX_DISCOVERY_ASSETS) {
          discoveryLimitReached = true;
          continue;
        }
        if (localBytes + item.url.length > MAX_LOCAL_TOTAL) {
          continue;
        }
        const id = ++nextId;
        if (item.url.startsWith("data:")) {
          try {
            const { blob, svg } = readDataImage(item.url);
            const classification = classifyAssetMimeType(blob.type);
            if (!classification) continue;
            if (!op.isCurrent()) return;
            if (svg) svgPipelines.set(id, svg);
            assets.set(id, {
              ...classification,
              id,
              name: `data-${id}.${classification.format}`,
              size: blob.size,
              ...(item.dimensions ? { dimensions: item.dimensions } : {}),
              readable: true,
              ...(svg ? { status: svg.status } : {}),
              ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
              sources: ["data", ...(item.sources ?? [item.source])],
            });
            if (item.domContext) domContexts.set(id, item.domContext);
            readers.set(id, () =>
              Promise.resolve(svg ? { blob, svg } : { blob }),
            );
          } catch {
            continue;
          }
        } else if (isLocalBlobUrl(item.url)) {
          let sameOrigin = false;
          try {
            sameOrigin = new URL(item.url).origin === check.origin;
          } catch {
            sameOrigin = false;
          }
          const model = item.modelReference === true;
          if (model && (!sameOrigin || !documentId)) continue;
          assets.set(id, {
            id,
            name: `blob-${id}`,
            format: "unknown",
            category: model ? "model" : "image",
            size: null,
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            readable: sameOrigin,
            sources: ["blob", ...(item.sources ?? [item.source])],
          });
          if (sameOrigin) {
            const targetTabId = tabId;
            const targetDocId = documentId;
            const targetUrl = item.url;
            readers.set(id, async () => {
              if (
                !op.isCurrent() ||
                activeTabId !== targetTabId ||
                activeDocumentId !== targetDocId
              ) {
                throw new Error("unavailable");
              }
              const selectedDocument = documentScope;
              if (model) {
                if (!selectedDocument) throw new Error("unavailable");
                await assertCurrentDocument(selectedDocument, op.signal);
              }
              const res = await withOperationTimeout(
                chrome.scripting.executeScript({
                  target,
                  func: readObservedResource,
                  args: [
                    targetUrl,
                    model ? maxBytesForFormat("glb") : MAX_ASSET_BYTES,
                    origin,
                    false,
                    null,
                    model,
                  ],
                }),
                10000,
                op.signal,
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              if (model && selectedDocument)
                await assertCurrentDocument(selectedDocument, op.signal);
              const data = res[0]?.result as
                | { mime?: unknown; body?: unknown; reason?: unknown }
                | undefined;
              return model
                ? processObservedBlobModel(
                    data ?? {},
                    maxBytesForFormat("glb"),
                    op.signal,
                  )
                : processFetchedResult(data ?? {});
            });
          }
        }
        urls.set(item.url, id);
        sourceIdentities.set(id, `resource:${item.url}`);
        localBytes += item.url.length;
      }

      const inlineSeen = new Set<string>();
      const resolvedSvgs =
        selected.images && snapshot.svgs.length
          ? (await import("./svg/resolver")).resolveInlineSvgs(
              snapshot.svgs,
              snapshot.svgHints,
            )
          : [];
      if (!op.isCurrent()) return;
      for (const resolved of resolvedSvgs) {
        const {
          code,
          original,
          name,
          reconstructed,
          hasReconstructedAnimation,
          diagnostic: resolveDiagnostic,
        } = resolved;
        if (inlineSeen.has(code)) continue;
        if (assets.size >= MAX_DISCOVERY_ASSETS) {
          discoveryLimitReached = true;
          continue;
        }
        const size = new TextEncoder().encode(code).length;
        const retained =
          size + (original ? new TextEncoder().encode(original).length : 0);
        if (inlineBytes + retained > MAX_INLINE_TOTAL) break;

        if (resolveDiagnostic) {
          inlineSeen.add(code);
          inlineBytes += retained;
          const id = ++nextId;
          sourceIdentities.set(id, `inline:${code}`);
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

        inlineSeen.add(code);
        inlineBytes += retained;
        const id = ++nextId;
        sourceIdentities.set(id, `inline:${code}`);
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
        const capturedPipeline = pipeline;
        readers.set(id, () =>
          Promise.resolve({
            blob: capturedPipeline.previewBlob,
            svg: capturedPipeline,
          }),
        );
      }

      if (!op.isCurrent()) return;
      emit({
        assets: [...assets.values()],
        host: check.host,
        supported: true,
        scanned: true,
        error: null,
        skippedCrossOriginFrames:
          snapshot.coverage?.skippedCrossOriginFrames ?? 0,
        scanTruncated: snapshot.coverage?.truncated === true,
      });
      if (external && documentScope) verificationScheduler.wake(500);
    } catch {
      if (op.isCurrent()) {
        emit({
          assets: [],
          host: check.host,
          supported: true,
          scanned: true,
          error: "popupScanFailed",
        });
      }
    }
  }

  async function acquireEntry(
    asset: Asset,
    op: ReturnType<typeof scope.begin>,
    readBoundedFont?: (signal: AbortSignal) => Promise<AssetReadResult>,
    onAcquired?: () => void,
    priority: TaskPriority = "manual",
  ): Promise<AssetReadResult> {
    const reader = readers.get(asset.id);
    if (!reader || !activeOrigin) throw new Error("unavailable");
    let pending = readCache.get(asset.id);
    if (pending) budget.touch(`popup:${asset.id}`);
    while (!pending) {
      if (!op.isCurrent() || readers.get(asset.id) !== reader)
        throw new Error("unavailable");
      const admission = readAdmission.reserve(
        `popup:${asset.id}`,
        asset.size ??
          maxBytesForFormat(asset.category === "model" ? "glb" : asset.format),
        priority,
        op.signal,
        () => readCache.has(asset.id) || readers.get(asset.id) !== reader,
      );
      const reservation =
        admission instanceof Promise ? await admission : admission;
      if (!op.isCurrent() || readers.get(asset.id) !== reader) {
        reservation?.release();
        throw new Error("unavailable");
      }
      pending = readCache.get(asset.id);
      if (pending) {
        reservation?.release();
        continue;
      }
      if (!reservation) {
        const error = new SvgStageError(
          "oversize",
          "decoding",
          "size_limit_exceeded",
          "session_budget_exceeded",
        );
        const latest = assets.get(asset.id);
        if (
          op.isCurrent() &&
          latest &&
          latest.status === undefined &&
          !isDownloadBlockedByPolicy(latest)
        ) {
          assets.set(asset.id, {
            ...latest,
            status: error.diagnostic.status,
            diagnostic: error.diagnostic,
          });
          emit({ assets: [...assets.values()] });
        }
        throw error;
      }
      pending = (readBoundedFont ? readBoundedFont(op.signal) : reader())
        .then((result) => {
          if (
            !op.isCurrent() ||
            readers.get(asset.id) !== reader ||
            assets.get(asset.id)?.mediaStatus === "protected"
          )
            throw new Error("unavailable");
          const derivedBytes = result.svg
            ? result.svg.previewBlob.size +
              (result.svg.exportDecision.svgText?.length ?? 0) +
              (result.svg.reconstructedSource?.length ?? 0)
            : 0;
          const ok = budget.commit(
            `popup:${asset.id}`,
            result.blob.size + derivedBytes,
            "original",
            {
              onEvict: () => {
                readCache.delete(asset.id);
                svgPipelines.delete(asset.id);
              },
            },
          );
          if (!ok) {
            throw new SvgStageError(
              "oversize",
              "decoding",
              "size_limit_exceeded",
              "session_budget_exceeded",
            );
          }
          return result;
        })
        .catch((error) => {
          if (op.isCurrent()) {
            readCache.delete(asset.id);
            const current = assets.get(asset.id);
            if (
              current &&
              error instanceof SvgStageError &&
              // A failed cache admission must not erase a known safety limit
              // or an earlier security/authorization denial.
              (error.diagnostic.reason !== "session_budget_exceeded" ||
                !isDownloadBlockedByPolicy(current))
            ) {
              assets.set(asset.id, {
                ...current,
                status: error.diagnostic.status,
                diagnostic: error.diagnostic,
              });
              emit({ assets: [...assets.values()] });
            }
          }
          throw error;
        })
        .finally(() => {
          reservation.release();
        });
      readCache.set(asset.id, pending);
      const current = assets.get(asset.id);
      if (
        current &&
        current.status === undefined &&
        !current.diagnostic &&
        !current.mediaStatus
      ) {
        assets.set(asset.id, { ...current, status: "loading" });
        emit({ assets: [...assets.values()] });
      }
    }
    const result = await pending;
    if (
      !op.isCurrent() ||
      !assets.has(asset.id) ||
      assets.get(asset.id)?.mediaStatus === "protected"
    )
      throw new Error("unavailable");
    onAcquired?.();
    const { blob, svg } = result;
    if (svg) svgPipelines.set(asset.id, svg);
    let current = assets.get(asset.id);
    const classification = classifyAssetMimeType(blob.type);
    if (classification && isMediaCategory(classification.category)) {
      throw new Error("Media assets are outside the public product scope");
    }
    if (current && classification) {
      let rasterInfo: RasterHeaderInfo | null = null;
      if (isRasterFormat(classification.format)) {
        rasterInfo = parseRasterDimensions(
          new Uint8Array(await blob.arrayBuffer()),
          classification.format,
        );
      }
      current = assets.get(asset.id);
      if (!op.isCurrent() || !current || current.mediaStatus === "protected")
        throw new Error("unavailable");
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
      const source = observedHttp.get(asset.id)?.url;
      if (
        source &&
        activeOrigin &&
        isRasterFormat(classification.format) &&
        isExternalSinglePixel(source, activeOrigin, dimensions)
      ) {
        if (suppressImage(source, asset.id))
          emit({ assets: [...assets.values()] });
        throw new Error("unavailable");
      }
      const {
        animated: _oldAnimation,
        diagnostic: _oldDiagnostic,
        mediaStatus,
        fontFace: _oldFontFace,
        advancedMetadata: _oldAdvancedMetadata,
        advancedThumbnailStatus: previousThumbnailStatus,
        modelPreviewFailure: previousModelPreviewFailure,
        declaredImage: _declaredImage,
        ...base
      } = current;
      const previousThumbnail = thumbnailSources.get(asset.id);
      const changedThumbnail =
        previousThumbnail && previousThumbnail.deref() !== blob;
      if (changedThumbnail) thumbnailSources.set(asset.id, new WeakRef(blob));
      const updated: Asset = {
        ...base,
        ...(changedThumbnail ? { revision: (current.revision ?? 0) + 1 } : {}),
        ...classification,
        ...(result.fontFace ? { fontFace: result.fontFace } : {}),
        ...(result.advancedMetadata
          ? {
              advancedMetadata: result.advancedMetadata,
              ...(result.advancedMetadata.kind === "texture"
                ? {
                    dimensions: {
                      width: result.advancedMetadata.width,
                      height: result.advancedMetadata.height,
                    },
                  }
                : {}),
            }
          : {}),
        ...(previousThumbnailStatus === "rendering_failed" && !changedThumbnail
          ? {
              advancedThumbnailStatus: previousThumbnailStatus,
              ...(previousModelPreviewFailure
                ? { modelPreviewFailure: previousModelPreviewFailure }
                : {}),
            }
          : {}),
        ...(!isMediaCategory(classification.category) && mediaStatus
          ? { mediaStatus }
          : {}),
        category,
        ...(animated !== undefined ? { animated } : {}),
        ...(dimensions && result.advancedMetadata?.kind !== "texture"
          ? { dimensions }
          : {}),
        formatConfidence: "confirmed",
        // Preserve the source filename for family grouping and source identity.
        name: exportName(current, blob, false),
        size: blob.size,
        ...(svg ? { status: svg.status } : { status: "ready" }),
        ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
      };
      if (
        changedThumbnail ||
        current.declaredImage ||
        current.formatConfidence !== "confirmed" ||
        current.format !== updated.format ||
        current.category !== updated.category ||
        current.size !== updated.size ||
        current.status !== updated.status ||
        JSON.stringify(current.fontFace) !== JSON.stringify(updated.fontFace) ||
        JSON.stringify(current.advancedMetadata) !==
          JSON.stringify(updated.advancedMetadata) ||
        current.advancedThumbnailStatus !== updated.advancedThumbnailStatus ||
        current.modelPreviewFailure !== updated.modelPreviewFailure ||
        current.animated !== updated.animated ||
        current.dimensions?.width !== updated.dimensions?.width ||
        current.dimensions?.height !== updated.dimensions?.height
      ) {
        assets.set(asset.id, updated);
        registerModelTextures(updated, result);
        emit({ assets: [...assets.values()] });
      } else if (result.modelPreview) {
        registerModelTextures(updated, result);
        emit({ assets: [...assets.values()] });
      }
    }
    return result;
  }

  // All entry points (thumbnail, detail and batch) share status updates.
  async function readEntry(
    asset: Asset,
    readBoundedFont?: (signal: AbortSignal) => Promise<AssetReadResult>,
    priority: TaskPriority = "manual",
  ): Promise<AssetReadResult> {
    const op = scope.begin();
    markTaskPriority(op.signal, priority);
    const revision = op.revision;
    const finish = processingMetrics.start("acquire", asset.category);
    const latestAsset = assets.get(asset.id);
    const progress =
      latestAsset && assetTrust(latestAsset) !== "verified"
        ? verificationProgress.begin(asset.id)
        : undefined;
    try {
      const result = await acquireEntry(
        asset,
        op,
        readBoundedFont,
        progress?.acquired,
        priority,
      );
      finish();
      return result;
    } catch (error) {
      finish(op.signal.aborted ? "cancelled" : "error");
      throw error;
    } finally {
      progress?.finish();
      op.cancel();
      const latest = assets.get(asset.id);
      if (scope.isCurrent(revision) && latest?.status === "loading") {
        assets.set(asset.id, { ...latest, status: "source_unavailable" });
        emit({ assets: [...assets.values()] });
      }
    }
  }

  async function read(asset: Asset): Promise<Blob> {
    const { blob } = await readEntry(asset);
    return blob;
  }

  function hasCachedSvg(asset: Asset): boolean {
    return (
      Boolean(activeOrigin) &&
      assets.has(asset.id) &&
      readCache.has(asset.id) &&
      svgPipelines.has(asset.id)
    );
  }

  async function readThumbnail(asset: Asset): Promise<Blob> {
    const current = assets.get(asset.id);
    if (!current || !activeOrigin || current.declaredImage)
      throw new Error("unavailable");
    if (current.sources.includes("blob") && !readCache.has(current.id))
      throw new Error("unavailable");
    // Prefer validated bytes from the thumbnail verification or detail read.
    // A previously verified, evicted preview may be reacquired when needed.
    if (
      (current.sources.includes("dom") ||
        current.sources.includes("background")) &&
      !current.sources.includes("data") &&
      !current.sources.includes("blob") &&
      !readCache.has(current.id) &&
      current.status !== "ready"
    ) {
      throw new Error("unavailable");
    }
    return (await readEntry(current, undefined, "visible")).blob;
  }

  async function readIsolatedPreview(
    asset: Asset,
    userSignal: AbortSignal,
    purpose: "thumbnail" | "detail" = "thumbnail",
  ): Promise<IsolatedRasterPreview> {
    const document = documentScope;
    const current = assets.get(asset.id);
    const url = previewSource(asset);
    const format = current && streamRasterFormat(current.format);
    if (!document || !current || !url || !format || current.declaredImage)
      throw new Error("unavailable");
    const op = scope.begin();
    const priority = purpose === "detail" ? "manual" : "visible";
    const signal = markTaskPriority(
      AbortSignal.any([op.signal, userSignal]),
      priority,
    );
    const size = current.size ?? current.observedSize ?? null;
    const disk = size === null || size > MAX_ISOLATED_PREVIEW_BYTES;
    const limit = size ?? MAX_ISOLATED_PREVIEW_BYTES;
    const key = `isolated-preview:${asset.id}:${crypto.randomUUID()}`;
    let retained = false;
    try {
      if (limit <= 0) throw new Error("oversize");
      await assertCurrentDocument(document, signal);
      const reservation = await readAdmission.reserve(
        key,
        disk ? DISK_RASTER_WORKING_BYTES : limit * 2,
        priority,
        signal,
      );
      if (!reservation) throw new Error("oversize");
      let result: IsolatedRasterPreview;
      try {
        result = disk
          ? await readDiskRasterPreview(
              url,
              format,
              purpose === "detail"
                ? DISK_RASTER_DETAIL_EDGE
                : DISK_RASTER_THUMBNAIL_EDGE,
              signal,
            )
          : await readIsolatedRasterPreview(url, format, limit, signal);
        await assertCurrentDocument(document, signal);
        const latest = assets.get(asset.id);
        if (
          !latest ||
          latest.revision !== current.revision ||
          previewSource(latest) !== url ||
          assetTrust(latest) === "unsafe"
        )
          throw new Error("unavailable");
        const blob = result instanceof Blob ? result : result.blob;
        if (!budget.commit(key, blob.size, "derived_preview", { pinned: true }))
          throw new Error("oversize");
      } finally {
        reservation.release();
      }
      const release = () => {
        budget.evict(key);
        op.cancel();
      };
      signal.addEventListener("abort", release, { once: true });
      if (signal.aborted) {
        release();
        throw new Error("unavailable");
      }
      retained = true;
      return result;
    } finally {
      if (!retained) op.cancel();
    }
  }

  async function assertCurrentDocument(
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (!state.scanned || document !== documentScope)
      throw new Error("unavailable");
    const key = detectionKey(document.tabId);
    const [[tab], opts] = await withOperationTimeout(
      Promise.all([
        chrome.tabs.query({ active: true, currentWindow: true }),
        chrome.storage.session.get(key),
      ]),
      5000,
      signal,
    );
    signal.throwIfAborted();
    if (
      document !== documentScope ||
      tab?.id !== document.tabId ||
      tab.windowId !== document.windowId ||
      tab.url !== document.href ||
      opts[key] !== document.origin
    )
      throw new Error("unavailable");
    const [reply] = await withOperationTimeout(
      chrome.scripting.executeScript({
        target: { tabId: document.tabId, documentIds: [document.documentId] },
        world: "ISOLATED",
        func: quickDocumentIdentity,
        args: [document.origin],
      }),
      5000,
      signal,
    );
    signal.throwIfAborted();
    if (
      document !== documentScope ||
      reply?.frameId !== 0 ||
      reply.documentId !== document.documentId ||
      reply.result?.generation !== document.generation ||
      reply.result.href !== document.href
    )
      throw new Error("unavailable");
  }

  async function renderThumbnail(
    asset: Asset,
    userSignal: AbortSignal,
    render: (blob: Blob, signal: AbortSignal) => Promise<Blob>,
  ) {
    const document = documentScope;
    const identity = sourceIdentities.get(asset.id);
    const automatic = automaticReaders.get(asset.id);
    const op = scope.begin();
    const signal = markTaskPriority(
      AbortSignal.any([op.signal, userSignal]),
      "visible",
    );
    function current() {
      const item = assets.get(asset.id);
      if (
        document !== documentScope ||
        !identity ||
        identity !== sourceIdentities.get(asset.id) ||
        !item ||
        (item.format !== asset.format &&
          !(
            asset.category === "font" &&
            asset.format === "unknown" &&
            item.category === "font"
          )) ||
        item.revision !== asset.revision ||
        !canAutoThumbnail(item)
      )
        throw new Error("unavailable");
      return item;
    }
    // Only the current source may receive an automatic inspection result.
    function publish(update: (item: Asset) => Asset, allowCancelled = false) {
      if (
        !op.isCurrent() ||
        (!allowCancelled && signal.aborted) ||
        document !== documentScope ||
        identity !== sourceIdentities.get(asset.id)
      )
        return;
      const item = assets.get(asset.id);
      if (
        !item ||
        item.format !== asset.format ||
        item.revision !== asset.revision
      )
        return;
      assets.set(asset.id, update(item));
      emit({ assets: [...assets.values()] });
    }
    const advanced = asset.category !== "font";
    let progress: ReturnType<typeof verificationProgress.begin> | undefined;
    let started = false;
    let inspected = false;
    try {
      if (!document) throw new Error("unavailable");
      // Claim the card before awaiting document checks or read admission.
      // Existing automatic acquisitions settle before reserving a second slot.
      thumbnailClaims.add(asset.id);
      const verification = automaticAdvancedInspections.get(asset.id);
      if (verification)
        await withOperationTimeout(verification, 120_000, signal).catch(
          () => {},
        );
      signal.throwIfAborted();
      current();
      await assertCurrentDocument(document, signal);
      const item = current();
      // Font acquisition already owns its reservation in readEntry. Do not
      // hold a second read slot while waiting for the first one to be granted.
      // The shared read belongs to the document, not the mounted card.
      if (item.category === "font" && automatic) {
        const { blob } = await readEntry(item, automatic, "visible");
        signal.throwIfAborted();
        await assertCurrentDocument(document, signal);
        current();
        const png = await render(blob, signal);
        current();
        signal.throwIfAborted();
        thumbnailSources.set(asset.id, new WeakRef(blob));
        return png;
      }
      const thumbnailBufferLimit = completeBufferLimitForFormat(item.format);
      const knownThumbSize = item.size ?? item.observedSize ?? null;
      const prepared = glbPreviewGeometry.get(asset.id);
      const preparedKey = `glb-preview:${asset.id}`;
      if (prepared) budget.touch(preparedKey);
      const reserveBytes =
        knownThumbSize && knownThumbSize > 0
          ? Math.min(knownThumbSize, thumbnailBufferLimit)
          : thumbnailBufferLimit;
      const reservation = await readAdmission.reserve(
        `thumbnail:${asset.id}`,
        reserveBytes,
        "visible",
        signal,
      );
      if (!reservation) throw new Error("limit");
      try {
        signal.throwIfAborted();
        current();
        const cached = readCache.get(asset.id);
        if (advanced) {
          if (assetTrust(item) !== "verified")
            progress = verificationProgress.begin(asset.id);
          started = true;
          publish(
            ({ modelPreviewFailure: _failure, previewState, ...item }) => ({
              ...item,
              ...(previewState && previewState.status !== "reduced"
                ? { previewState }
                : {}),
              advancedThumbnailStatus: "checking",
            }),
          );
        }
        const glbRangeUrl =
          item.format === "glb" ? glbSources.get(asset.id) : undefined;
        const runSelective = async (url: string) =>
          (await import("./glb-thumbnail")).renderObservedGlbThumbnail({
            document,
            url,
            signal,
            publish,
            render,
            assertDocument: async () => {
              await assertCurrentDocument(document, signal);
              current();
            },
            onInspected: () => {
              inspected = true;
            },
            onStreamInspected: (sourceBytes, details) => {
              if (op.isCurrent() && !signal.aborted)
                glbInspections.set(asset.id, {
                  sourceBytes,
                  details,
                  revision: asset.revision,
                });
            },
          });
        if (
          prepared &&
          prepared.revision === asset.revision &&
          !isDownloadBlockedByPolicy(current()) &&
          glbPreviewGeometry.get(asset.id) === prepared
        ) {
          inspected = true;
          const png = await render(prepared.blob, signal);
          await assertCurrentDocument(document, signal);
          current();
          signal.throwIfAborted();
          publish((latest) => ({
            ...latest,
            previewState: { status: "reduced" },
          }));
          budget.evict(preparedKey);
          return png;
        }
        if (
          !cached &&
          glbRangeUrl &&
          (knownThumbSize ?? 0) > thumbnailBufferLimit
        )
          return await runSelective(glbRangeUrl);
        let result: AssetReadResult | undefined;
        try {
          result = cached ? await cached : await automatic?.(signal);
        } catch (readError) {
          if (
            glbRangeUrl &&
            !signal.aborted &&
            (await import("./glb-thumbnail")).isOversizeThumbnailError(
              readError,
            )
          ) {
            try {
              return await runSelective(glbRangeUrl);
            } catch (previewError) {
              signal.throwIfAborted();
              if (inspected && previewError instanceof ModelPreviewError)
                throw previewError;
            }
          }
          throw readError;
        }
        const blob = result?.blob;
        if (!result || !blob?.size) throw new Error("limit");
        progress?.acquired();
        await assertCurrentDocument(document, signal);
        current();
        signal.throwIfAborted();
        if (advanced && result.advancedMetadata) {
          const metadata = result.advancedMetadata;
          // Reuse the existing bounded original cache. Never replace a
          // concurrent explicit acquisition or retain unaccounted source bytes.
          if (readCache.has(asset.id) && readCache.get(asset.id) !== cached)
            throw new Error("unavailable");
          if (!readCache.has(asset.id)) {
            const entry = Promise.resolve(result);
            if (
              budget.commit(`popup:${asset.id}`, blob.size, "original", {
                onEvict: () => {
                  if (readCache.get(asset.id) === entry)
                    readCache.delete(asset.id);
                },
              })
            )
              readCache.set(asset.id, entry);
          }
          registerModelTextures(item, result);
          publish((item) => ({
            ...item,
            size: blob.size,
            formatConfidence: "confirmed",
            status: "ready",
            advancedMetadata: metadata,
            ...(metadata.kind === "texture"
              ? {
                  dimensions: {
                    width: metadata.width,
                    height: metadata.height,
                  },
                }
              : {}),
          }));
          inspected = true;
          thumbnailSources.set(asset.id, new WeakRef(blob));
        }
        const png = await render(blob, signal);
        current();
        signal.throwIfAborted();
        thumbnailSources.set(asset.id, new WeakRef(blob));
        return png;
      } finally {
        reservation.release();
      }
    } catch (error) {
      if (advanced && started && !signal.aborted) {
        const limit =
          error instanceof RangeError ||
          (error instanceof ProcessingError && error.code === "limit") ||
          (error instanceof SvgStageError &&
            error.diagnostic.status === "size_limit_exceeded") ||
          (error instanceof Error && error.message === "limit");
        publish((item) => {
          if (inspected)
            return {
              ...item,
              advancedThumbnailStatus: "rendering_failed",
              ...(item.category === "model"
                ? {
                    modelPreviewFailure:
                      error instanceof ModelPreviewError
                        ? error.reason
                        : "render_failed",
                  }
                : {}),
            };
          if (
            error instanceof SvgStageError &&
            !limit &&
            assetTrust({ ...item, diagnostic: error.diagnostic }) === "unsafe"
          )
            return {
              ...item,
              status: error.diagnostic.status,
              diagnostic: error.diagnostic,
              advancedThumbnailStatus: "unavailable",
            };
          return {
            ...item,
            advancedThumbnailStatus: limit ? "limit" : "unavailable",
            ...(error instanceof ModelPreviewError
              ? { modelPreviewFailure: error.reason }
              : {}),
          };
        });
      }
      throw error;
    } finally {
      thumbnailClaims.delete(asset.id);
      progress?.finish();
      if (advanced && started) {
        const latest = assets.get(asset.id);
        if (latest?.advancedThumbnailStatus === "checking")
          publish(
            ({ advancedThumbnailStatus: _status, ...item }) => item,
            true,
          );
      }
      op.cancel();
    }
  }

  function sequenceSource(asset: Asset): SequenceSource | null {
    const evidence = sequenceEvidence.get(asset.id);
    if (
      !documentScope ||
      !evidence ||
      assets.get(asset.id) !== asset ||
      !eligibleSequenceAsset(asset) ||
      evidence.format !== asset.format ||
      evidence.width !== asset.dimensions?.width ||
      evidence.height !== asset.dimensions?.height
    )
      return null;
    return { asset, ...evidence };
  }

  async function reportDecodedFrame(
    asset: Asset,
    blob: Blob,
    width: number,
    height: number,
  ) {
    const document = documentScope;
    const entry = readCache.get(asset.id);
    const url = observedHttp.get(asset.id)?.dom
      ? observedHttp.get(asset.id)?.url
      : undefined;
    const current = assets.get(asset.id);
    if (
      !document ||
      !url ||
      !entry ||
      !current ||
      !eligibleSequenceAsset(current) ||
      !isSequenceFormat(current.format) ||
      (await entry).blob !== blob
    )
      return;
    const dimensions =
      decodedFrames.get(blob) ??
      (await sequenceDimensions(blob, current.format));
    if (
      document !== documentScope ||
      readCache.get(asset.id) !== entry ||
      !dimensions ||
      dimensions.width !== width ||
      dimensions.height !== height
    )
      return;
    const existing = sequenceEvidence.get(asset.id);
    decodedFrames.set(blob, { width, height });
    if (
      existing?.width === width &&
      existing.height === height &&
      existing.format === current.format
    )
      return;
    sequenceEvidence.set(asset.id, {
      url,
      format: current.format,
      width,
      height,
    });
    emit({ assets: [...assets.values()] });
  }

  async function readSequenceFrame(
    document: QuickDocumentScope,
    frame: SequenceSource,
    userSignal?: AbortSignal,
    cachedOnly = false,
  ) {
    const op = scope.begin();
    const signal = userSignal
      ? AbortSignal.any([op.signal, userSignal])
      : op.signal;
    function current(verified: boolean) {
      const asset = assets.get(frame.asset.id);
      if (
        !asset ||
        asset.revision !== frame.asset.revision ||
        assetTrust(asset) === "unsafe" ||
        (verified && !eligibleSequenceAsset(asset)) ||
        !canReadAsset(asset) ||
        !observedHttp.get(asset.id)?.dom ||
        observedHttp.get(asset.id)?.url !== frame.url ||
        documentScope !== document ||
        asset.format !== frame.format
      )
        throw new Error("unavailable");
      return asset;
    }
    try {
      await assertCurrentDocument(document, signal);
      const asset = current(cachedOnly);
      const cached = cachedOnly ? readCache.get(asset.id) : undefined;
      if (cachedOnly && !cached) throw new Error("unavailable");
      const blob = cached ? (await cached).blob : await read(asset);
      signal.throwIfAborted();
      const existing = decodedFrames.get(blob);
      const dimensions =
        existing ?? (await sequenceDimensions(blob, frame.format));
      if (
        !dimensions ||
        dimensions.width !== frame.width ||
        dimensions.height !== frame.height
      )
        throw new Error("invalid sequence frame");
      if (!existing) {
        const image = await createImageBitmap(blob);
        try {
          if (image.width !== frame.width || image.height !== frame.height)
            throw new Error("invalid sequence frame");
        } finally {
          image.close();
        }
      }
      await assertCurrentDocument(document, signal);
      current(true);
      decodedFrames.set(blob, dimensions);
      return blob;
    } finally {
      op.cancel();
    }
  }

  function retainSequencePreview(
    document: QuickDocumentScope,
    id: number,
    bytes: number,
    evict: () => void,
  ) {
    const asset = assets.get(id);
    if (document !== documentScope || !asset || !eligibleSequenceAsset(asset))
      return null;
    const key = `sequence-preview:${id}:${crypto.randomUUID()}`;
    if (!budget.commit(key, bytes, "derived", { onEvict: evict })) return null;
    return () => budget.evict(key);
  }

  function verifyPreview(
    asset: Asset,
    priority: TaskPriority = "visible",
  ): Promise<Asset | undefined> {
    const existing = previewVerifications.get(asset.id);
    if (existing) return existing;
    const op = scope.begin();
    markTaskPriority(op.signal, priority);
    const currentScope = documentScope;
    const pending = verifyObservedAssetPreview({
      asset: assets.get(asset.id),
      scanned: state.scanned,
      activeOrigin,
      observed: observedHttp.get(asset.id),
      attempts: previewVerificationAttempts,
      beginVerification: () => verificationProgress.begin(asset.id).finish,
      signal: op.signal,
      isCurrent: op.isCurrent,
      verifyDocumentScope: currentScope
        ? () => assertCurrentDocument(currentScope, op.signal)
        : undefined,
      readComplete: async (item) =>
        (await readEntry(item, undefined, priority)).blob,
      getLatestAsset: (id) => assets.get(id),
      applyUpdate: (updated, expectedRevision) => {
        const latest = assets.get(asset.id);
        if (
          !latest ||
          latest.revision !== expectedRevision ||
          latest.status === "loading" ||
          assetTrust(latest) !== "unverified" ||
          latest.validationStage === "container_validated"
        )
          return;
        assets.set(asset.id, updated);
        emit({ assets: [...assets.values()] });
      },
    }).finally(() => {
      if (previewVerifications.get(asset.id) === pending)
        previewVerifications.delete(asset.id);
      op.cancel();
    });
    previewVerifications.set(asset.id, pending);
    return pending;
  }

  async function inspectSvg(asset: Asset): Promise<SvgPipelineResult | null> {
    const cached = svgPipelines.get(asset.id);
    if (cached) return cached;
    const { svg } = await readEntry(asset);
    return svg ?? null;
  }

  function reportDimensions(id: number, width: number, height: number) {
    const asset = assets.get(id);
    if (
      !state.scanned ||
      !asset ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width * height > SVG_BUDGETS.maxDecodedPixels
    ) {
      return;
    }
    const source = observedHttp.get(id)?.url;
    if (
      source &&
      activeOrigin &&
      !isAdvancedAsset(asset) &&
      !isMediaCategory(asset.category) &&
      isExternalSinglePixel(source, activeOrigin, { width, height })
    ) {
      if (suppressImage(source, id)) emit({ assets: [...assets.values()] });
      return;
    }
    if (asset.dimensions) return;
    assets.set(id, { ...asset, dimensions: { width, height } });
    emit({ assets: [...assets.values()] });
  }

  function previewSource(asset: Asset): string | null {
    const entry = observedHttp.get(asset.id);
    // Network-only records are not replayed automatically for thumbnails.
    const current = assets.get(asset.id);
    return entry?.dom &&
      current &&
      !current.mediaStatus &&
      canPreviewNative(current)
      ? entry.url
      : null;
  }

  function canDownloadOriginal(asset: Asset): boolean {
    const current = assets.get(asset.id);
    return Boolean(
      current &&
        observedHttp.has(asset.id) &&
        canDownloadUnverifiedOriginal(current, observedHttp.get(asset.id)?.url),
    );
  }

  async function downloadOriginal(asset: Asset): Promise<number> {
    const entry = observedHttp.get(asset.id);
    const document = documentScope;
    const source = sourceIdentities.get(asset.id);
    const op = scope.begin();
    try {
      if (!entry || !document || !source || !canDownloadOriginal(asset))
        throw new Error("unavailable");
      await assertCurrentDocument(document, op.signal);
      const latest = assets.get(asset.id);
      if (
        !op.isCurrent() ||
        !latest ||
        latest.revision !== asset.revision ||
        document !== documentScope ||
        observedHttp.get(asset.id) !== entry ||
        sourceIdentities.get(asset.id) !== source ||
        !canDownloadUnverifiedOriginal(latest, entry.url)
      )
        throw new Error("unavailable");
      const id = await requestImageDownload(entry.url, latest);
      if (document === documentScope) {
        void quickDownloadKey(document, source)
          .then(({ key, identity }) => {
            if (document === documentScope)
              return chrome.storage.session.set({ [key]: { identity, id } });
          })
          .catch(() => {});
      }
      return id;
    } finally {
      op.cancel();
    }
  }

  async function inspectLargeGlb(
    asset: Asset,
    userSignal: AbortSignal,
    priority: TaskPriority = "manual",
  ) {
    const url = glbSources.get(asset.id);
    const tabId = activeTabId;
    const documentId = activeDocumentId;
    const origin = activeOrigin;
    const document = documentScope;
    const current = assets.get(asset.id);
    if (
      asset.format !== "glb" ||
      !current ||
      isDownloadBlockedByPolicy(current) ||
      !document ||
      !url ||
      tabId === null ||
      !documentId ||
      !origin
    )
      throw new Error("unavailable");
    const op = scope.begin();
    const signal = markTaskPriority(
      AbortSignal.any([op.signal, userSignal, AbortSignal.timeout(120_000)]),
      priority,
    );
    const reservation = await readAdmission.reserve(
      `glb:${asset.id}`,
      16 * BINARY_CHUNK_BYTES,
      priority,
      signal,
    );
    const progress =
      priority === "automatic"
        ? verificationProgress.begin(asset.id)
        : undefined;
    try {
      if (!reservation) throw new Error("limit");
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (tab?.id !== tabId || isInspectableTabUrl(tab.url).origin !== origin)
        throw new Error("unavailable");
      await assertCurrentDocument(document, signal);
      const cached = glbInspections.get(asset.id);
      if (
        cached &&
        cached.revision === current.revision &&
        current.advancedMetadata?.kind === "model" &&
        current.originalDownloadState === "unverified_allowed"
      )
        return { ...cached, dependencies: [] };
      const { inspectObservedGlbRanges, applyGlbMetadata } = await import(
        "./glb-thumbnail"
      );
      const result = await inspectObservedGlbRanges(
        tabId,
        documentId,
        origin,
        url,
        signal,
        priority === "automatic",
      );
      await assertCurrentDocument(document, signal);
      const latest = assets.get(asset.id);
      if (
        !op.isCurrent() ||
        signal.aborted ||
        !latest ||
        latest.revision !== current.revision ||
        glbSources.get(asset.id) !== url ||
        isDownloadBlockedByPolicy(latest)
      )
        throw new Error("unavailable");
      progress?.acquired();
      assets.set(
        asset.id,
        applyGlbMetadata(
          latest,
          result.sourceBytes,
          result.details,
          result.streamed,
          result.preview ? result.thumbnailAdmission?.allowed : false,
        ),
      );
      if (result.streamed)
        glbInspections.set(asset.id, {
          sourceBytes: result.sourceBytes,
          details: result.details,
          revision: latest.revision,
        });
      if (
        priority === "automatic" &&
        result.preview &&
        result.preview.size > 0 &&
        result.preview.size <= 12 * BINARY_CHUNK_BYTES &&
        result.details.geometryPayload !== "invalid"
      ) {
        const entry = { blob: result.preview, revision: latest.revision };
        if (
          budget.commit(
            `glb-preview:${asset.id}`,
            entry.blob.size,
            "geometry",
            {
              onEvict: () => {
                if (glbPreviewGeometry.get(asset.id) === entry)
                  glbPreviewGeometry.delete(asset.id);
              },
            },
          )
        )
          glbPreviewGeometry.set(asset.id, entry);
      }
      emit({ assets: [...assets.values()] });
      return result;
    } finally {
      progress?.finish();
      reservation?.release();
      op.cancel();
    }
  }

  async function readReducedGlbPreview(
    asset: Asset,
    document: QuickDocumentScope,
    url: string,
    userSignal: AbortSignal,
    progress: (bytes: number) => void,
  ): Promise<AdvancedPreview> {
    const op = scope.begin();
    const lifetime = AbortSignal.any([op.signal, userSignal]);
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(120_000)]);
    const reservation = await readAdmission.reserve(
      `glb-reduced:${asset.id}`,
      16 * BINARY_CHUNK_BYTES,
      "manual",
      signal,
    );
    let retained = false;
    const release = () => {
      reservation?.release();
      op.cancel();
    };
    try {
      if (!reservation) throw new Error("limit");
      await assertCurrentDocument(document, signal);
      const { inspectObservedGlbStream } = await import("./glb-stream");
      const result = await inspectObservedGlbStream(
        document,
        url,
        signal,
        true,
        progress,
      );
      await assertCurrentDocument(document, signal);
      const latest = assets.get(asset.id);
      if (
        !op.isCurrent() ||
        signal.aborted ||
        !latest ||
        latest.revision !== asset.revision ||
        glbSources.get(asset.id) !== url ||
        assetTrust(latest) === "unsafe"
      )
        throw new Error("unavailable");
      const { applyGlbMetadata } = await import("./glb-thumbnail");
      assets.set(
        asset.id,
        applyGlbMetadata(
          latest,
          result.sourceBytes,
          result.details,
          true,
          result.preview ? result.thumbnailAdmission?.allowed : false,
        ),
      );
      glbInspections.set(asset.id, {
        sourceBytes: result.sourceBytes,
        details: result.details,
        revision: latest.revision,
      });
      emit({ assets: [...assets.values()] });
      if (!result.preview || result.details.geometryPayload === "invalid")
        throw new Error("GLB reduced preview unavailable");
      lifetime.addEventListener("abort", release, { once: true });
      if (lifetime.aborted) {
        release();
        throw new Error("unavailable");
      }
      retained = true;
      return {
        kind: "model",
        format: "glb",
        details: result.details,
        blob: result.preview,
        sourceBytes: result.sourceBytes,
        reduced: true,
      };
    } finally {
      if (!retained) release();
    }
  }

  async function readObservedGlbPreview(
    asset: Asset,
    userSignal: AbortSignal,
    progress: (bytes: number) => void,
  ): Promise<AdvancedPreview> {
    const document = documentScope;
    const url = glbSources.get(asset.id);
    const current = assets.get(asset.id);
    if (
      !document ||
      !url ||
      asset.format !== "glb" ||
      !current ||
      assetTrust(current) === "unsafe"
    )
      throw new Error("unavailable");
    if (
      (current.size ?? current.observedSize ?? 0) >
      MAX_WEBSITE_GLB_PREVIEW_BYTES
    )
      return readReducedGlbPreview(
        current,
        document,
        url,
        userSignal,
        progress,
      );
    const { tabId, documentId, origin, href } = document;
    const op = scope.begin();
    const lifetime = AbortSignal.any([op.signal, userSignal]);
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]);
    const reservation = await readAdmission.reserve(
      `glb-preview:${asset.id}`,
      MAX_WEBSITE_GLB_PREVIEW_BYTES + 4 * BINARY_CHUNK_BYTES,
      "manual",
      signal,
    );
    if (!reservation) {
      op.cancel();
      throw new Error("limit");
    }
    const token = crypto.randomUUID();
    const target = { tabId, documentIds: [documentId] };
    const execute = (action: "open" | "read" | "close") =>
      chrome.scripting.executeScript({
        target,
        func: observedResourceChunk,
        args: [
          token,
          action,
          url,
          origin,
          "model/gltf-binary",
          MAX_WEBSITE_GLB_PREVIEW_BYTES,
          new URL(url).origin !== origin,
        ],
      });
    let opened = false;
    let retained = false;
    let unlock: (() => void) | undefined;
    const release = () => {
      reservation.release();
      op.cancel();
    };
    try {
      unlock = await acquireObservedStreamLock(documentId, signal);
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      signal.throwIfAborted();
      if (tab?.id !== tabId || tab.url !== href || documentScope !== document)
        throw new Error("unavailable");
      opened = true;
      const [start] = await withOperationTimeout(execute("open"), 8000, signal);
      const source = start?.result;
      if (!source || source.reason) throw new Error("unavailable");
      const parts: Blob[] = [];
      let size = 0;
      for (;;) {
        signal.throwIfAborted();
        const [reply] = await withOperationTimeout(
          execute("read"),
          8000,
          signal,
        );
        const part = reply?.result;
        if (
          typeof part?.body !== "string" ||
          part.body.length > Math.ceil(BINARY_CHUNK_BYTES / 3) * 4
        )
          throw new Error("incomplete GLB");
        const bytes = base64Bytes(part.body);
        size += bytes.length;
        if (
          bytes.length > BINARY_CHUNK_BYTES ||
          size > MAX_WEBSITE_GLB_PREVIEW_BYTES ||
          (!part.done && bytes.length === 0)
        )
          throw new Error("GLB size limit");
        if (bytes.length) parts.push(new Blob([bytes]));
        progress(size);
        if (part.done) break;
      }
      if (source.size != null && size !== source.size)
        throw new Error("incomplete GLB");
      const blob = new Blob(parts, { type: "model/gltf-binary" });
      const { details } = await assetWorker.run(
        { operation: "model.metadata", blob },
        signal,
      );
      signal.throwIfAborted();
      lifecycleRelease();
      retained = true;
      return { kind: "model", format: "glb", details, blob, sourceBytes: size };
    } finally {
      try {
        if (opened) {
          await withOperationTimeout(
            execute("close"),
            1000,
            new AbortController().signal,
          ).catch(() => {});
        }
      } finally {
        unlock?.();
        if (!retained) release();
      }
    }

    function lifecycleRelease() {
      // Keep the preview's source bytes accounted until the detail closes.
      lifetime.addEventListener("abort", release, { once: true });
      if (lifetime.aborted) release();
    }
  }

  function dispose() {
    clear();
    scope.dispose();
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
    chrome.tabs.onRemoved.removeListener(onTabRemoved);
  }

  return {
    verificationProgress,
    documentScope: () => documentScope,
    assertCurrentDocument,
    sourceIdentity: (id) => sourceIdentities.get(id),
    inspect,
    clear,
    dispose,
    read,
    readThumbnail,
    readIsolatedPreview,
    renderThumbnail,
    sequenceSource,
    sequenceAsset: (id) => assets.get(id),
    domContext: (id) => domContexts.get(id),
    reportDecodedFrame,
    readSequenceFrame,
    retainSequencePreview,
    verifyPreview,
    inspectLargeGlb,
    readObservedGlbPreview,
    hasCachedSvg,
    inspectSvg,
    getTabHost,
    permissionOrigin: (asset) =>
      assets.get(asset.id)?.diagnostic?.reason === "fetch_failed_or_blocked"
        ? (permissionOrigins.get(asset.id) ?? null)
        : null,
    previewSource,
    sourceDetails: (asset) => {
      const current = assets.get(asset.id);
      return current
        ? assetSourceDetails(current, observedHttp.get(asset.id)?.url ?? null)
        : null;
    },
    observedUrls: () => {
      const urls = new Set(collectObservedUrls(observedHttp, sourceIdentities));
      for (const asset of assets.values()) {
        if (!asset.declaredImage) continue;
        const source = observedHttp.get(asset.id)?.url;
        if (source) urls.delete(source);
        const identity = sourceIdentities.get(asset.id);
        if (identity?.startsWith("resource:")) {
          urls.delete(identity.slice("resource:".length));
        }
      }
      return urls;
    },
    reportDimensions,
    canDownloadOriginal,
    downloadOriginal,
    budgetSnapshot: () => budget.snapshot(),
  };
}
