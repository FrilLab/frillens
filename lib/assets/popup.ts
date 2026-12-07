import type { AcquisitionAttempt, Asset, AssetSource } from "../../types/asset";
import type { SequenceSource } from "../../types/image-sequence";
import type {
  RecordedResourceMetadata,
  RecordedResourceProvider,
} from "../../types/recorded-resource";
import type { AssetDomContext } from "../../types/semantic";
import {
  type BudgetSnapshot,
  createAssetSessionBudget,
} from "../runtime/budget";
import { hostPermissionPattern, httpUrl } from "../runtime/http-url";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { parseResourceMetadataList } from "../runtime/resource-metadata";
import {
  createOperationScope,
  sleepWithSignal,
  withOperationTimeout,
} from "../runtime/session";
import type { StreamMediaFormat } from "../wasm/iso";
import { assetWorker, ProcessingError } from "../workers/client";
import type { ArchivePart, StreamInspection } from "../workers/protocol";
import { isAdvancedAsset } from "./advanced-format";
import type { AdvancedPreview } from "./advanced-inspection";
import { assetTrust } from "./asset-trust";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES, streamChunks } from "./binary-source";
import { classifyAssetMimeType } from "./classify";
import { createSvgPipelineFromBytes } from "./content";
import { parseRasterDimensions, type RasterHeaderInfo } from "./dimensions";
import {
  collectDocumentAssets,
  DOM_SCAN_LIMITS,
  type DomImage,
  type DomMedia,
  hasHttpAssetEvidence,
  htmlDocumentUrl,
  isExternalSinglePixel,
  MAX_INLINE_TOTAL,
  parseDomImage,
  parseDomSnapshot,
  parseSuppressedImageUrls,
  parseTextureCandidates,
} from "./dom";
import { exportName } from "./export";
import { extendedFormat } from "./extended-formats";
import { FileDestinationError } from "./file-destination";
import {
  eligibleSequenceAsset,
  isSequenceFormat,
  sequenceDimensions,
} from "./image-sequence";
import { verifyObservedAssetPreview } from "./large-raster";
import { isLocalBlobUrl, MAX_LOCAL_TOTAL } from "./local";
import { isMediaCategory, isMediaFile, MEDIA_MIME } from "./media";
import { type AssetSourceDetails, assetSourceDetails } from "./metadata";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
  requestImageDownload,
} from "./native-download";
import { observedResourceChunk } from "./observed-stream";
import { processAdvancedBody } from "./popup-advanced";
import { completeBufferLimitForFormat } from "./processing-policy";
import { detectionKey } from "./quick-detection";
import { quickDownloadKey } from "./quick-download-state";
import { collectObservedUrls } from "./quick-gltf";
import { quickDocumentIdentity, quickMediaSnapshot } from "./quick-observer";
import {
  assetFilename,
  canReadAsset,
  isNonAssetMime,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_MEDIA_BYTES,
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
  readObservedMediaMetadata,
  readObservedResource,
} from "./resource-reader";
import { classifyAssetsSemantically } from "./semantic-classify";
import { isRasterFormat } from "./signatures";
import {
  inspectMediaStream,
  largeMediaRoute,
  streamMediaFormat,
} from "./stream-media";
import { resolveInlineSvgs } from "./svg/resolver";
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

export interface PopupInspectionState {
  assets: Asset[];
  host: string;
  supported: boolean;
  scanned: boolean;
  error: string | null;
  discoveryLimitReached?: boolean;
}

export interface PopupSession {
  documentScope: () => QuickDocumentScope | null;
  assertCurrentDocument: (
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) => Promise<void>;
  sourceIdentity: (id: number) => string | undefined;
  inspect: (external?: boolean, expectedTabId?: number) => Promise<void>;
  clear: () => void;
  dispose: () => void;
  read: (asset: Asset) => Promise<Blob>;
  readThumbnail: (asset: Asset) => Promise<Blob>;
  renderThumbnail: (
    asset: Asset,
    signal: AbortSignal,
    render: (blob: Blob, signal: AbortSignal) => Promise<Blob>,
  ) => Promise<Blob>;
  sequenceSource: (asset: Asset) => SequenceSource | null;
  sequenceAsset: (id: number) => Asset | undefined;
  domContext: (id: number) => AssetDomContext | undefined;
  reportDecodedFrame: (
    asset: Asset,
    blob: Blob,
    width: number,
    height: number,
  ) => Promise<void>;
  readSequenceFrame: (
    document: QuickDocumentScope,
    frame: SequenceSource,
    signal?: AbortSignal,
    cachedOnly?: boolean,
  ) => Promise<Blob>;
  retainSequencePreview: (
    document: QuickDocumentScope,
    id: number,
    bytes: number,
    evict: () => void,
  ) => (() => void) | null;
  verifyPreview: (asset: Asset) => Promise<Asset | undefined>;
  probeMediaMetadata: (asset: Asset) => Promise<void>;
  hasCachedSvg: (asset: Asset) => boolean;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  getTabHost: (
    expectedTabId?: number,
  ) => Promise<{ host: string; supported: boolean }>;
  permissionOrigin: (asset: Asset) => string | null;
  previewSource: (asset: Asset) => string | null;
  sourceDetails: (asset: Asset) => AssetSourceDetails | null;
  observedUrls: () => ReadonlySet<string>;
  reportDimensions: (id: number, width: number, height: number) => void;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  readObservedGlbPreview: (
    asset: Asset,
    signal: AbortSignal,
    progress: (bytes: number) => void,
  ) => Promise<AdvancedPreview>;
  inspectLargeGlb: (
    asset: Asset,
    signal: AbortSignal,
  ) => Promise<
    import("../workers/protocol").ModelInspection & { sourceBytes: number }
  >;
  inspectLargeMedia: (
    asset: Asset,
    signal: AbortSignal,
    progress: (bytes: number, total: number) => void,
    destination?: FileSystemFileHandle,
  ) => Promise<StreamInspection | null>;
  canStreamArchive: (asset: Asset) => boolean;
  archiveMediaParts: (
    asset: Asset,
    signal: AbortSignal,
  ) => AsyncIterable<ArchivePart>;
  budgetSnapshot?: () => BudgetSnapshot;
}

export function isInspectableTabUrl(rawUrl: string | undefined): {
  supported: boolean;
  host: string;
  origin: string | null;
} {
  if (!rawUrl) return { supported: false, host: "", origin: null };
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol)) {
      return { supported: false, host: url.protocol, origin: null };
    }
    return { supported: true, host: url.host, origin: url.origin };
  } catch {
    return { supported: false, host: "", origin: null };
  }
}

export function createPopupSession(
  onChange: (state: PopupInspectionState) => void,
  recordedProvider?: RecordedResourceProvider,
): PopupSession {
  let activeTabId: number | null = null;
  let activeOrigin: string | null = null;
  let activeDocumentId: string | null = null;
  let nextId = 0;
  let documentScope: QuickDocumentScope | null = null;
  const sourceIdentities = new Map<number, string>();
  const suppressedImages = new Set<string>();

  const scope = createOperationScope();
  const budget = createAssetSessionBudget();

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
  const mediaSources = new Map<number, string>();
  let streaming = false;
  const observedHttp = new Map<number, { url: string; dom: boolean }>();
  const previewVerificationAttempts = new Set<number>();
  const mediaMetadataAttempts = new Set<number>();
  let mediaProbeTail: Promise<void> = Promise.resolve();
  let allowExternalMedia = false;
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

  function refreshSemanticClassifications() {
    if (assets.size === 0) return;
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

  function emit(next: Partial<PopupInspectionState>) {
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
      if (assets.size >= MAX_ASSETS) {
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
      if (suppressImage(identity.slice("resource:".length), id))
        emit({ assets: [...assets.values()] });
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
    activeDocumentId = null;
    documentScope = null;
    sourceIdentities.clear();
    suppressedImages.clear();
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
    mediaSources.clear();
    glbSources.clear();
    previewVerificationAttempts.clear();
    mediaMetadataAttempts.clear();
    mediaProbeTail = Promise.resolve();
    allowExternalMedia = false;
    discoveryLimitReached = false;
    emit({ assets: [], scanned: false, error: null });
  }

  function suppressImage(url: string, id?: number, remember = true): boolean {
    if (remember && suppressedImages.size < 200) suppressedImages.add(url);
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
    previewVerificationAttempts.delete(id);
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
    allowExternalMedia = external;
    try {
      const results = await withOperationTimeout(
        chrome.scripting.executeScript({
          target: { tabId },
          func: collectDocumentAssets,
          args: [[...SVG_VISUAL_PROPERTIES], DOM_SCAN_LIMITS, external],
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
      const timeOrigin =
        typeof rawResult?.timeOrigin === "number" &&
        Number.isFinite(rawResult.timeOrigin) &&
        rawResult.timeOrigin > 0
          ? rawResult.timeOrigin
          : null;
      const recordedScope =
        recordedProvider && external && timeOrigin !== null
          ? { tabId, origin, timeOrigin }
          : null;
      const recordedUrls = new Map<string, RecordedResourceMetadata>();
      let nextRecordedRefresh = 0;
      async function refreshRecordedMetadata(): Promise<boolean> {
        if (
          !recordedProvider ||
          !recordedScope ||
          !op.isCurrent() ||
          Date.now() < nextRecordedRefresh
        )
          return false;
        nextRecordedRefresh = Date.now() + 10000;
        try {
          const list = await recordedProvider.list(recordedScope, op.signal);
          if (!op.isCurrent() || !list) return false;
          for (const item of list) {
            if (recordedUrls.size < MAX_ASSETS || recordedUrls.has(item.url)) {
              const previous = recordedUrls.get(item.url);
              recordedUrls.set(
                item.url,
                item.mime && previous?.mime !== item.mime
                  ? item
                  : { ...previous, ...item },
              );
            }
          }
          return true;
        } catch {
          return false;
        }
      }
      if (recordedScope) await refreshRecordedMetadata();
      if (!op.isCurrent()) return;
      const observed = new Set(snapshot.urls.map((item) => item.url));
      for (const url of recordedUrls.keys()) {
        if (
          suppressedImages.has(url) ||
          observed.has(url) ||
          snapshot.urls.length >= MAX_ASSETS
        )
          continue;
        const metadata = recordedUrls.get(url);
        const classification = classifyAssetMimeType(metadata?.mime ?? "");
        if (
          isNonAssetMime(metadata?.mime ?? "") ||
          (classification &&
            ((isAdvancedAsset(classification) &&
              classification.category !== "font") ||
              isMediaCategory(classification.category)))
        )
          continue;
        const item = parseDomImage({ url, source: "dom" });
        if (item) snapshot.urls.push(item);
      }
      const urls = new Map<string, number>();
      let inlineBytes = 0;
      let localBytes = 0;

      const mergeSources = (asset: Asset, sources: AssetSource[]) => [
        ...new Set([...asset.sources, ...sources]),
      ];

      function hasBoundedRecordedFont(url: string) {
        const size = recordedUrls.get(url)?.observedSize;
        return typeof size === "number" && size > 0 && size <= MAX_ASSET_BYTES;
      }

      function registerAdvancedReader(asset: Asset, url: string) {
        const id = asset.id;
        const sameOrigin = new URL(url).origin === origin;
        // Large/range GLB acquisition retains its same-origin restriction.
        if (asset.format === "glb" && sameOrigin) glbSources.set(id, url);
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
          if (
            asset.category === "font" &&
            (!automatic || hasBoundedRecordedFont(url)) &&
            recordedProvider &&
            recordedScope &&
            recordedUrls.has(url)
          ) {
            body = await recordedProvider.read(
              recordedScope,
              { url, font: true },
              op.signal,
            );
            readStrategy = "recorded_bridge";
            if (!op.isCurrent()) throw new Error("unavailable");
          }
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
              const response = await chrome.scripting.executeScript({
                target,
                func: readObservedResource,
                args: [url, limit, origin, !sameOrigin && external],
              });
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
            limit,
            url,
            signal,
            onRejectedMime: () =>
              recordAttempt(
                id,
                describeRead(readStrategy, "rejected", body, readPermission),
              ),
            onAcceptedBytes: (byteLength) =>
              recordAttempt(
                id,
                describeRead(
                  readStrategy,
                  "available",
                  { mime: body.mime, status: body.status, size: byteLength },
                  readPermission,
                ),
              ),
          });
        };
        readers.set(id, () =>
          readAdvanced(maxBytesForFormat(asset.format), op.signal),
        );
        if (
          observed.has(url) ||
          (asset.category === "font" && hasBoundedRecordedFont(url))
        ) {
          const autoLimit = completeBufferLimitForFormat(asset.format);
          automaticReaders.set(id, (signal) =>
            readAdvanced(autoLimit, signal, true),
          );
        }
      }

      function registerImage(item: DomImage): boolean {
        if (item.url === documentUrl)
          return suppressImage(item.url, urls.get(item.url));
        const recorded = recordedUrls.get(item.url);
        const recordedClassification = classifyAssetMimeType(
          recorded?.mime ?? "",
        );
        const candidate =
          recordedClassification?.category === "font" &&
          (!item.classification || item.classification.category === "font")
            ? recordedClassification
            : item.classification;
        const advanced = candidate && isAdvancedAsset(candidate);
        const font = candidate?.category === "font";
        const recordedFont = recordedClassification?.category === "font";
        const sameOriginCandidate = new URL(item.url).origin === origin;
        if (
          advanced &&
          (!documentId ||
            (font
              ? (!sameOriginCandidate && !external) ||
                (!observed.has(item.url) && !(external && recordedFont))
              : (!sameOriginCandidate && !external) || !observed.has(item.url)))
        )
          return false;
        if (!advanced) {
          if (isNonAssetMime(recorded?.mime ?? ""))
            return suppressImage(item.url, urls.get(item.url), false);
          if (isExternalSinglePixel(item.url, origin, item.dimensions)) {
            return suppressImage(item.url, urls.get(item.url));
          }
          if (item.dimensions) suppressedImages.delete(item.url);
          if (suppressedImages.has(item.url)) return false;
        }
        const mimeClassification = classifyAssetMimeType(recorded?.mime ?? "");
        const classification =
          !advanced &&
          mimeClassification &&
          !isAdvancedAsset(mimeClassification) &&
          !isMediaCategory(mimeClassification.category)
            ? mimeClassification
            : candidate;
        const observedSize = item.observedSize ?? recorded?.observedSize;
        const itemSources: AssetSource[] = observed.has(item.url)
          ? [...(item.sources ?? [item.source])]
          : [];
        if (recordedUrls.has(item.url)) itemSources.push("network");
        const existingId = urls.get(item.url);
        const existing =
          existingId === undefined ? undefined : assets.get(existingId);
        if (existing) {
          const next: Asset = {
            ...existing,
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
          if (JSON.stringify(next) === JSON.stringify(existing)) return false;
          assets.set(existing.id, next);
          if (item.domContext && !domContexts.has(next.id)) {
            domContexts.set(next.id, item.domContext);
          }
          if (
            font &&
            next.category === "font" &&
            (existing.category !== "font" ||
              ((observed.has(item.url) || hasBoundedRecordedFont(item.url)) &&
                !automaticReaders.has(next.id)))
          )
            registerAdvancedReader(next, item.url);
          return true;
        }
        if (
          !hasHttpAssetEvidence(
            item.url,
            origin,
            classification?.format,
            item.dimensions,
            observedSize,
          )
        )
          return false;
        if (assets.size >= MAX_ASSETS) {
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
          readable: sameOrigin || external,
          sources: itemSources,
        };
        urls.set(item.url, id);
        sourceIdentities.set(id, `resource:${item.url}`);
        if (item.domContext) domContexts.set(id, item.domContext);
        assets.set(id, asset);
        if (
          external &&
          (observed.has(item.url) || recordedUrls.has(item.url))
        ) {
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
            if (recordedProvider && recordedScope) {
              const body = await recordedProvider.read(
                recordedScope,
                { url: targetUrl },
                op.signal,
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              recordAttempt(
                id,
                describeRead(
                  "recorded_bridge",
                  body ? "available" : "unavailable",
                  body ?? undefined,
                ),
              );
              if (body)
                return processObservedResult(
                  body,
                  assets.get(id)?.format ?? asset.format,
                );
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
        if (!external) return;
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
            observed.add(url);
            if (registerImage(item)) changed = true;
          }
        }
        return changed;
      };

      const mediaIds = new Map<string, number>();
      function registerMedia(item: DomMedia): boolean {
        const recorded = recordedUrls.get(item.url);
        const observedSize =
          classifyAssetMimeType(recorded?.mime ?? "")?.format === item.format
            ? (item.observedSize ?? recorded?.observedSize)
            : item.observedSize;
        const knownId = mediaIds.get(item.url);
        const existing =
          knownId === undefined ? undefined : assets.get(knownId);
        if (existing) {
          const next: Asset = {
            ...existing,
            ...(item.duration ? { duration: item.duration } : {}),
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            ...(item.poster ? { poster: item.poster } : {}),
            ...(observedSize ? { observedSize } : {}),
            ...(item.status === "protected"
              ? {
                  mediaStatus: "protected" as const,
                  readable: false,
                  status: "source_unavailable" as const,
                }
              : {}),
          };
          if (item.status === "protected") {
            readers.delete(existing.id);
            mediaSources.delete(existing.id);
            observedHttp.delete(existing.id);
            readCache.delete(existing.id);
            budget.evict(`popup:${existing.id}`);
          }
          if (JSON.stringify(next) === JSON.stringify(existing)) return false;
          assets.set(existing.id, next);
          return true;
        }
        if (assets.size >= MAX_ASSETS) {
          discoveryLimitReached = true;
          return false;
        }
        const isBlob =
          isLocalBlobUrl(item.url) && new URL(item.url).origin === origin;
        const url = httpUrl(item.url);
        const canAttempt =
          item.status !== "protected" &&
          item.status !== "stream_manifest" &&
          (isBlob ||
            Boolean(
              !item.status &&
                url &&
                (isMediaFile(item.format) || extendedFormat(item.format)) &&
                (url.origin === origin || external),
            ));
        const id = ++nextId;
        mediaIds.set(item.url, id);
        sourceIdentities.set(id, `media:${item.url}`);
        assets.set(id, {
          id,
          name: url
            ? assetFilename(url, item.format)
            : `${item.category}-${id}`,
          category: item.category,
          ...(item.duration ? { duration: item.duration } : {}),
          format: item.format,
          size: null,
          ...(observedSize ? { observedSize } : {}),
          ...(item.poster ? { poster: item.poster } : {}),
          readable: canAttempt,
          ...(item.status ? { mediaStatus: item.status } : {}),
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
          sources: isBlob ? ["dom", "blob"] : ["dom"],
        });
        if (
          external &&
          url &&
          !item.status &&
          (isMediaFile(item.format) || extendedFormat(item.format))
        ) {
          observedHttp.set(id, { url: url.href, dom: true });
        }
        if (canAttempt && (isBlob || url?.origin === origin))
          mediaSources.set(id, item.url);
        if (canAttempt)
          readers.set(id, async () => {
            if (!op.isCurrent()) throw new Error("unavailable");
            if (isBlob) {
              const res = await withOperationTimeout(
                chrome.scripting.executeScript({
                  target,
                  func: readObservedResource,
                  args: [item.url, MAX_MEDIA_BYTES, origin, false],
                }),
                10000,
                op.signal,
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              return processObservedResult(
                res[0]?.result ?? {},
                item.format,
                "media",
                op.signal,
              );
            }
            if (!url) throw new Error("unavailable");
            if (recordedProvider && recordedScope) {
              const body = await recordedProvider.read(
                recordedScope,
                { url: url.href, media: true },
                op.signal,
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              if (body)
                return processObservedResult(
                  body,
                  item.format,
                  "media",
                  op.signal,
                );
            }
            const res = await withOperationTimeout(
              chrome.scripting.executeScript({
                target,
                func: readObservedResource,
                args: [url.href, MAX_MEDIA_BYTES, origin, external],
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
                item.format,
                "media",
                op.signal,
              );
              outcome = "available";
              return result;
            } catch (error) {
              if (data?.body) outcome = "rejected";
              throw error;
            } finally {
              recordAttempt(id, describeRead("page_cors", outcome, data));
              const current = assets.get(id);
              const size =
                data && "observedSize" in data
                  ? data.observedSize
                  : data?.status === 200 && "size" in data
                    ? data.size
                    : undefined;
              if (
                op.isCurrent() &&
                current &&
                typeof size === "number" &&
                Number.isSafeInteger(size) &&
                size > 0
              ) {
                assets.set(id, { ...current, observedSize: size });
              }
            }
          });
        return true;
      }
      for (const item of snapshot.media ?? []) registerMedia(item);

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
                [
                  ...new Set([...urls.keys(), ...mediaIds.keys(), ...observed]),
                ].slice(0, 200),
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
          let changed = false;
          const live = parseDomSnapshot(result);
          for (const url of parseSuppressedImageUrls(
            result.suppressedImageUrls,
            origin,
          )) {
            observed.delete(url);
            if (suppressImage(url, urls.get(url))) changed = true;
          }
          for (const item of live.urls) {
            observed.add(item.url);
            if (registerImage(item)) changed = true;
          }
          for (const item of live.media ?? []) {
            if (registerMedia(item)) changed = true;
          }
          for (const item of parseResourceMetadataList(result.sizeUpdates)) {
            const id = urls.get(item.url) ?? mediaIds.get(item.url);
            const asset = id === undefined ? undefined : assets.get(id);
            if (
              !asset &&
              item.observedSize &&
              observed.has(item.url) &&
              !suppressedImages.has(item.url)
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
          if (changed) emit({ assets: [...assets.values()] });
          changed = false;
          if (recordedScope && (await refreshRecordedMetadata())) {
            if (!op.isCurrent()) return;
            for (const [url, metadata] of recordedUrls) {
              const mediaId = mediaIds.get(url);
              const media =
                mediaId === undefined ? undefined : assets.get(mediaId);
              const classification = classifyAssetMimeType(metadata.mime ?? "");
              if (media) {
                if (
                  metadata.observedSize &&
                  media.observedSize !== metadata.observedSize &&
                  classification?.format === media.format
                ) {
                  assets.set(media.id, {
                    ...media,
                    observedSize: metadata.observedSize,
                  });
                  changed = true;
                }
                continue;
              }
              if (
                !observed.has(url) &&
                classification &&
                ((isAdvancedAsset(classification) &&
                  classification.category !== "font") ||
                  isMediaCategory(classification.category))
              )
                continue;
              const item = parseDomImage({ url, source: "dom" });
              if (item && registerImage(item)) changed = true;
            }
          }
          if (changed) emit({ assets: [...assets.values()] });
        } catch {
          // The observer may expire or the inspected document may navigate.
        }
        if (op.isCurrent())
          op.setTimeout(() => void pollObservedAssets(), 2000);
      }
      if (external) op.setTimeout(() => void pollObservedAssets(), 2000);

      for (const item of snapshot.locals) {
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
        if (assets.size >= MAX_ASSETS) {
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
        if (inlineSeen.has(code)) continue;
        if (assets.size >= MAX_ASSETS) {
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
      });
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
    readBoundedFont?: () => Promise<AssetReadResult>,
  ): Promise<AssetReadResult> {
    const reader = readers.get(asset.id);
    if (!reader || !activeOrigin) throw new Error("unavailable");
    let pending = readCache.get(asset.id);
    if (pending) budget.touch(`popup:${asset.id}`);
    while (!pending) {
      if (!op.isCurrent() || readers.get(asset.id) !== reader)
        throw new Error("unavailable");
      const reservation = budget.reserveRead(
        `popup:${asset.id}`,
        asset.size ??
          maxBytesForFormat(asset.category === "model" ? "glb" : asset.format),
      );
      if (!reservation) {
        // A concurrent detail or media read may temporarily occupy the budget.
        // Wait instead of dropping a visible image or calling it oversized.
        if (
          budget.snapshot().inFlightReads > 0 &&
          (await sleepWithSignal(50, op.signal))
        ) {
          pending = readCache.get(asset.id);
          continue;
        }
        throw new SvgStageError(
          "oversize",
          "decoding",
          "size_limit_exceeded",
          "session_budget_exceeded",
        );
      }
      pending = (readBoundedFont ?? reader)()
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
            if (current && error instanceof SvgStageError) {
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
    const { blob, svg } = result;
    if (svg) svgPipelines.set(asset.id, svg);
    const current = assets.get(asset.id);
    const classification = classifyAssetMimeType(blob.type);
    if (current && classification) {
      let rasterInfo: RasterHeaderInfo | null = null;
      if (isRasterFormat(classification.format)) {
        rasterInfo = parseRasterDimensions(
          new Uint8Array(await blob.arrayBuffer()),
          classification.format,
        );
      }
      if (!op.isCurrent() || !assets.has(asset.id))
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
          ? { advancedThumbnailStatus: previousThumbnailStatus }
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
        name: exportName(current, blob),
        size: blob.size,
        ...(svg ? { status: svg.status } : { status: "ready" }),
        ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
      };
      if (
        changedThumbnail ||
        current.formatConfidence !== "confirmed" ||
        current.format !== updated.format ||
        current.category !== updated.category ||
        current.size !== updated.size ||
        current.status !== updated.status ||
        JSON.stringify(current.fontFace) !== JSON.stringify(updated.fontFace) ||
        JSON.stringify(current.advancedMetadata) !==
          JSON.stringify(updated.advancedMetadata) ||
        current.advancedThumbnailStatus !== updated.advancedThumbnailStatus ||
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
    readBoundedFont?: () => Promise<AssetReadResult>,
  ): Promise<AssetReadResult> {
    const op = scope.begin();
    const revision = op.revision;
    try {
      return await acquireEntry(asset, op, readBoundedFont);
    } finally {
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
    if (!current || !activeOrigin) throw new Error("unavailable");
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
    return read(current);
  }

  async function assertCurrentDocument(
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (!state.scanned || document !== documentScope)
      throw new Error("unavailable");
    const key = detectionKey(document.tabId);
    const [[tab], opts] = await Promise.all([
      chrome.tabs.query({ active: true, currentWindow: true }),
      chrome.storage.session.get(key),
    ]);
    signal.throwIfAborted();
    if (
      document !== documentScope ||
      tab?.id !== document.tabId ||
      tab.windowId !== document.windowId ||
      tab.url !== document.href ||
      opts[key] !== document.origin
    )
      throw new Error("unavailable");
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId: document.tabId, documentIds: [document.documentId] },
      world: "ISOLATED",
      func: quickDocumentIdentity,
      args: [document.origin],
    });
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
    const signal = AbortSignal.any([op.signal, userSignal]);
    function current() {
      const item = assets.get(asset.id);
      if (
        document !== documentScope ||
        !identity ||
        identity !== sourceIdentities.get(asset.id) ||
        !item ||
        item.format !== asset.format ||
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
    let started = false;
    let inspected = false;
    try {
      if (!document) throw new Error("unavailable");
      current();
      await assertCurrentDocument(document, signal);
      const item = current();
      const thumbnailBufferLimit = completeBufferLimitForFormat(item.format);
      const knownThumbSize = item.size ?? item.observedSize ?? null;
      const reserveBytes =
        knownThumbSize && knownThumbSize > 0
          ? Math.min(knownThumbSize, thumbnailBufferLimit)
          : thumbnailBufferLimit;
      let reservation = budget.reserveRead(
        `thumbnail:${asset.id}`,
        reserveBytes,
      );
      while (!reservation && budget.snapshot().inFlightReads > 0) {
        if (!(await sleepWithSignal(50, signal)))
          throw new Error("unavailable");
        current();
        reservation = budget.reserveRead(`thumbnail:${asset.id}`, reserveBytes);
      }
      if (!reservation) throw new Error("limit");
      try {
        const cached = readCache.get(asset.id);
        if (advanced) {
          started = true;
          publish((item) => ({ ...item, advancedThumbnailStatus: "checking" }));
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
          });
        if (
          !cached &&
          glbRangeUrl &&
          (knownThumbSize ?? 0) > thumbnailBufferLimit
        )
          return await runSelective(glbRangeUrl);
        let result: AssetReadResult | undefined;
        try {
          result = cached
            ? await cached
            : item.category === "font" && automatic
              ? await readEntry(item, () => automatic(op.signal))
              : await automatic?.(signal);
        } catch (readError) {
          if (
            glbRangeUrl &&
            !signal.aborted &&
            (await import("./glb-thumbnail")).isOversizeThumbnailError(
              readError,
            )
          ) {
            const png = await runSelective(glbRangeUrl).catch(() => null);
            signal.throwIfAborted();
            if (png) return png;
          }
          throw readError;
        }
        const blob = result?.blob;
        if (!result || !blob?.size) throw new Error("limit");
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
            return { ...item, advancedThumbnailStatus: "rendering_failed" };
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
          };
        });
      }
      throw error;
    } finally {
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

  async function verifyPreview(asset: Asset): Promise<Asset | undefined> {
    const op = scope.begin();
    const currentScope = documentScope;
    await verifyObservedAssetPreview({
      asset: assets.get(asset.id),
      scanned: state.scanned,
      activeOrigin,
      observed: observedHttp.get(asset.id),
      attempts: previewVerificationAttempts,
      signal: op.signal,
      isCurrent: op.isCurrent,
      verifyDocumentScope: currentScope
        ? () => assertCurrentDocument(currentScope, op.signal)
        : undefined,
      readComplete: read,
      getLatestAsset: (id) => assets.get(id),
      applyUpdate: (updated, expectedRevision) => {
        if (assets.get(asset.id)?.revision !== expectedRevision) return;
        assets.set(asset.id, updated);
        emit({ assets: [...assets.values()] });
      },
    });
    return op.isCurrent() ? assets.get(asset.id) : undefined;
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

  async function probeMediaMetadata(asset: Asset): Promise<void> {
    const current = assets.get(asset.id);
    const entry = observedHttp.get(asset.id);
    if (
      !state.scanned ||
      !current ||
      !entry?.dom ||
      !activeOrigin ||
      activeTabId === null ||
      !isMediaCategory(current.category) ||
      current.mediaStatus ||
      current.size !== null ||
      current.observedSize ||
      mediaMetadataAttempts.has(asset.id)
    )
      return;
    mediaMetadataAttempts.add(asset.id);
    const op = scope.begin();
    const origin = activeOrigin;
    const target = activeDocumentId
      ? { tabId: activeTabId, documentIds: [activeDocumentId] }
      : { tabId: activeTabId };
    const task = mediaProbeTail.then(async () => {
      try {
        if (!op.isCurrent() || assets.get(asset.id)?.mediaStatus) return;
        const results = await withOperationTimeout(
          chrome.scripting.executeScript({
            target,
            func: readObservedMediaMetadata,
            args: [entry.url, origin, allowExternalMedia],
          }),
          6000,
          op.signal,
        );
        const result = results[0]?.result;
        const latest = assets.get(asset.id);
        if (
          !op.isCurrent() ||
          !latest ||
          latest.mediaStatus ||
          observedHttp.get(asset.id) !== entry ||
          !result ||
          !Number.isSafeInteger(result.size) ||
          result.size <= 0 ||
          classifyAssetMimeType(result.mime)?.format !== latest.format
        )
          return;
        assets.set(asset.id, { ...latest, observedSize: result.size });
        emit({ assets: [...assets.values()] });
      } catch {
        // CORS or HEAD support can prevent an advisory size.
      } finally {
        op.cancel();
      }
    });
    mediaProbeTail = task.catch(() => {});
    await task;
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
    const current = assets.get(asset.id);
    const tabId = activeTabId;
    const origin = activeOrigin;
    const op = scope.begin();
    if (!entry || !current || !canDownloadOriginal(asset)) {
      throw new Error("unavailable");
    }
    const url = httpUrl(entry.url);
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (
      !op.isCurrent() ||
      tabId === null ||
      tab?.id !== tabId ||
      !origin ||
      isInspectableTabUrl(tab.url).origin !== origin ||
      observedHttp.get(asset.id) !== entry ||
      !canDownloadOriginal(asset) ||
      !url
    ) {
      throw new Error("unavailable");
    }
    const document = documentScope;
    const source = sourceIdentities.get(asset.id);
    const id = await requestImageDownload(url.href, current);
    if (document && source && document === documentScope) {
      void quickDownloadKey(document, source)
        .then(({ key, identity }) => {
          if (document === documentScope) {
            return chrome.storage.session.set({ [key]: { identity, id } });
          }
        })
        .catch(() => {});
    }
    return id;
  }

  async function inspectLargeGlb(asset: Asset, userSignal: AbortSignal) {
    const url = glbSources.get(asset.id);
    const tabId = activeTabId;
    const documentId = activeDocumentId;
    const origin = activeOrigin;
    if (
      asset.format !== "glb" ||
      !url ||
      tabId === null ||
      !documentId ||
      !origin
    )
      throw new Error("unavailable");
    const op = scope.begin();
    const signal = AbortSignal.any([
      op.signal,
      userSignal,
      AbortSignal.timeout(30000),
    ]);
    const reservation = budget.reserveRead(
      `glb:${asset.id}`,
      4 * BINARY_CHUNK_BYTES,
    );
    try {
      if (!reservation) throw new Error("limit");
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (tab?.id !== tabId || isInspectableTabUrl(tab.url).origin !== origin)
        throw new Error("unavailable");
      return await (await import("./glb-thumbnail")).inspectObservedGlbRanges(
        tabId,
        documentId,
        origin,
        url,
        signal,
      );
    } finally {
      reservation?.release();
      op.cancel();
    }
  }

  async function readObservedGlbPreview(
    asset: Asset,
    userSignal: AbortSignal,
    progress: (bytes: number) => void,
  ): Promise<AdvancedPreview> {
    const document = documentScope;
    const url = glbSources.get(asset.id);
    if (!document || !url || asset.format !== "glb")
      throw new Error("unavailable");
    const { tabId, documentId, origin, href } = document;
    const op = scope.begin();
    const lifetime = AbortSignal.any([op.signal, userSignal]);
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]);
    const reservation = budget.reserveRead(
      `glb-preview:${asset.id}`,
      MAX_WEBSITE_GLB_PREVIEW_BYTES + 4 * BINARY_CHUNK_BYTES,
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
        ],
      });
    let opened = false;
    let retained = false;
    const release = () => {
      reservation.release();
      op.cancel();
    };
    try {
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
      if (opened) {
        await withOperationTimeout(
          execute("close"),
          1000,
          new AbortController().signal,
        ).catch(() => {});
      }
      if (!retained) release();
    }

    function lifecycleRelease() {
      // Keep the preview's source bytes accounted until the detail closes.
      lifetime.addEventListener("abort", release, { once: true });
      if (lifetime.aborted) release();
    }
  }

  async function openObservedMedia(
    asset: Asset,
    userSignal: AbortSignal,
  ): Promise<
    | {
        stream: ReadableStream<Uint8Array>;
        format: StreamMediaFormat;
        size: number | null;
        signal: AbortSignal;
        close: () => Promise<void>;
        current: () => boolean;
        block: (reason: string) => void;
      }
    | StreamInspection
    | null
  > {
    const current = assets.get(asset.id);
    const url = mediaSources.get(asset.id);
    const { format } = current ?? asset;
    const localBlob = url !== undefined && isLocalBlobUrl(url);
    const streamFormat = streamMediaFormat(format);
    const expectedMime = streamFormat ? MEDIA_MIME[streamFormat] : null;
    const tabId = activeTabId;
    const documentId = activeDocumentId;
    const origin = activeOrigin;
    if (
      streaming ||
      !current ||
      (current.mediaStatus &&
        !(localBlob && current.mediaStatus === "stream_or_blob")) ||
      current.status === "export_restricted" ||
      current.status === "invalid_svg" ||
      !url ||
      tabId === null ||
      !documentId ||
      !origin ||
      userSignal.aborted ||
      (!streamFormat && !(localBlob && format === "unknown"))
    )
      return null;
    const op = scope.begin();
    const signal = AbortSignal.any([op.signal, userSignal]);
    const reservation = budget.reserveRead(
      `stream:${asset.id}`,
      4 * BINARY_CHUNK_BYTES,
    );
    if (!reservation) {
      op.cancel();
      return { scope: "container", status: "limit", bytes: 0 };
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
          expectedMime,
          Number.MAX_SAFE_INTEGER,
        ],
      });
    function isCurrent() {
      const latest = assets.get(asset.id);
      return (
        !signal.aborted &&
        mediaSources.get(asset.id) === url &&
        latest !== undefined &&
        (!latest.mediaStatus ||
          (localBlob && latest.mediaStatus === "stream_or_blob")) &&
        latest.status !== "export_restricted" &&
        latest.status !== "invalid_svg"
      );
    }
    function block(reason: string) {
      const latest = assets.get(asset.id);
      if (!latest || !isCurrent()) return;
      const error = new SvgStageError(
        "unsupported",
        "security_validation",
        "export_restricted",
        reason,
      );
      assets.set(asset.id, {
        ...latest,
        status: error.diagnostic.status,
        diagnostic: error.diagnostic,
      });
      emit({ assets: [...assets.values()] });
    }
    streaming = true;
    let opened = false;
    let retained = false;
    const close = async () => {
      op.cancel();
      if (opened) {
        await withOperationTimeout(
          execute("close"),
          1000,
          new AbortController().signal,
        ).catch(() => {});
      }
      reservation.release();
      streaming = false;
    };
    try {
      const [tab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (
        !isCurrent() ||
        tab?.id !== tabId ||
        isInspectableTabUrl(tab.url).origin !== origin
      )
        return null;
      opened = true;
      const response = await withOperationTimeout(
        execute("open"),
        8000,
        signal,
      );
      const source = response[0]?.result;
      if (!isCurrent() || !source) return null;
      if (source.reason === "mime" || source.reason === "restricted") {
        block(
          source.reason === "mime"
            ? "unsupported_mime"
            : "media_source_restricted",
        );
        return null;
      }
      if (source.reason)
        return {
          scope: "container",
          bytes: 0,
          status: source.reason === "limit" ? "limit" : "unavailable",
        };
      const declared =
        typeof source.mime === "string"
          ? classifyAssetMimeType(source.mime)?.format
          : undefined;
      if (
        (declared !== "mp4" &&
          declared !== "mov" &&
          declared !== "m4a" &&
          declared !== "wav" &&
          declared !== "mp3") ||
        (streamFormat && streamFormat !== declared)
      )
        return null;
      const size = source.size ?? null;
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (!isCurrent()) throw new Error("inspection_changed");
            const response = await withOperationTimeout(
              execute("read"),
              8000,
              signal,
            );
            const item = response[0]?.result;
            if (
              !isCurrent() ||
              typeof item?.body !== "string" ||
              item.body.length > Math.ceil(BINARY_CHUNK_BYTES / 3) * 4
            )
              throw new Error("incomplete");
            const bytes = base64Bytes(item.body);
            if (
              bytes.length > BINARY_CHUNK_BYTES ||
              (!bytes.length && !item.done)
            )
              throw new Error("invalid chunk");
            if (bytes.length) controller.enqueue(bytes);
            if (item.done) controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      retained = true;
      return {
        stream,
        size,
        format: declared,
        signal,
        close,
        current: isCurrent,
        block,
      };
    } catch {
      return signal.aborted
        ? null
        : { scope: "container", status: "unavailable", bytes: 0 };
    } finally {
      if (!retained) await close();
    }
  }

  async function inspectLargeMedia(
    asset: Asset,
    userSignal: AbortSignal,
    progress: (bytes: number, total: number) => void,
    destination?: FileSystemFileHandle,
  ): Promise<StreamInspection | null> {
    const current = assets.get(asset.id);
    if (current && largeMediaRoute(current) === "original") {
      return {
        scope: "container",
        status: "unavailable",
        bytes: 0,
      };
    }
    const source = await openObservedMedia(asset, userSignal);
    if (!source || !("stream" in source)) return source;
    try {
      const result = await inspectMediaStream(
        source.stream,
        source.format,
        source.size,
        source.signal,
        (bytes, total) => {
          if (source.current()) progress(bytes, total);
        },
        destination,
      );
      if (!source.current()) return null;
      if (result.status === "protected" || result.status === "invalid")
        source.block(
          result.status === "protected"
            ? "protected_media_container"
            : "invalid_media_container",
        );
      return result;
    } catch (error) {
      if (error instanceof FileDestinationError) throw error;
      return source.signal.aborted
        ? null
        : { scope: "container", status: "unavailable", bytes: 0 };
    } finally {
      await source.close();
    }
  }

  function canStreamArchive(asset: Asset) {
    const current = assets.get(asset.id);
    const url = mediaSources.get(asset.id);
    return Boolean(
      current &&
        url &&
        activeOrigin &&
        new URL(url).origin === activeOrigin &&
        !current.mediaStatus &&
        current.status !== "export_restricted" &&
        current.status !== "invalid_svg" &&
        streamMediaFormat(current.format) &&
        largeMediaRoute(current) === "stream",
    );
  }

  async function* archiveMediaParts(
    asset: Asset,
    signal: AbortSignal,
  ): AsyncIterable<ArchivePart> {
    if (!canStreamArchive(asset)) throw new Error("media source unavailable");
    const source = await openObservedMedia(asset, signal);
    if (!source || !("stream" in source))
      throw new Error("media source unavailable");
    try {
      yield {
        kind: "media",
        name: asset.name,
        size: source.size,
        format: source.format,
      };
      for await (const bytes of streamChunks(source.stream, source.signal))
        yield { kind: "chunk", bytes };
      source.signal.throwIfAborted();
      yield { kind: "end" };
    } finally {
      await source.close();
    }
  }

  function dispose() {
    clear();
    scope.dispose();
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
    chrome.tabs.onRemoved.removeListener(onTabRemoved);
  }

  return {
    documentScope: () => documentScope,
    assertCurrentDocument,
    sourceIdentity: (id) => sourceIdentities.get(id),
    inspect,
    clear,
    dispose,
    read,
    readThumbnail,
    renderThumbnail,
    sequenceSource,
    sequenceAsset: (id) => assets.get(id),
    domContext: (id) => domContexts.get(id),
    reportDecodedFrame,
    readSequenceFrame,
    retainSequencePreview,
    verifyPreview,
    probeMediaMetadata,
    inspectLargeMedia,
    inspectLargeGlb,
    readObservedGlbPreview,
    canStreamArchive,
    archiveMediaParts,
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
    observedUrls: () => collectObservedUrls(observedHttp, sourceIdentities),
    reportDimensions,
    canDownloadOriginal,
    downloadOriginal,
    budgetSnapshot: () => budget.snapshot(),
  };
}
