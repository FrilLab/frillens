import type { AcquisitionAttempt, Asset, AssetSource } from "../../types/asset";
import {
  type BudgetSnapshot,
  createAssetSessionBudget,
} from "../runtime/budget";
import {
  hostPermissionPattern,
  httpUrl,
  parseResourceBody,
  parseResourceMetadataList,
  requestRecordedResource,
} from "../runtime/resource-bridge";
import {
  createOperationScope,
  SessionOperationError,
  sleepWithSignal,
} from "../runtime/session";
import { MAX_STREAM_MEDIA_BYTES, type StreamMediaFormat } from "../wasm/iso";
import { assetWorker } from "../workers/client";
import type { ArchivePart, StreamInspection } from "../workers/protocol";
import { isAdvancedAsset } from "./advanced-format";
import { needsPreviewVerification } from "./asset-trust";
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
  MAX_INLINE_TOTAL,
  parseDomImage,
  parseDomSnapshot,
} from "./dom";
import { exportName } from "./export";
import { extendedFormat } from "./extended-formats";
import { FileDestinationError } from "./file-destination";
import { inspectFontBlob, isFontFormat } from "./font";
import { fetchObservedGlbRange, sampleGlbRanges } from "./glb-range";
import { isLocalBlobUrl, MAX_LOCAL_TOTAL } from "./local";
import { isMediaCategory, isMediaFile, MEDIA_MIME } from "./media";
import { type AssetSourceDetails, assetSourceDetails } from "./metadata";
import {
  canDownloadUnverifiedOriginal,
  canPreviewNative,
  requestImageDownload,
} from "./native-download";
import { observedMediaChunk } from "./observed-stream";
import { quickMediaSnapshot } from "./quick-observer";
import {
  assetFilename,
  canReadAsset,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_MEDIA_BYTES,
  maxBytesForFormat,
} from "./resource";
import {
  describeRead,
  hasHostPermission,
  processFetchedResult,
  processObservedResult,
  readAuthorizedImage,
  readDataImage,
  readObservedMediaMetadata,
  readObservedResource,
} from "./resource-reader";
import { isRasterFormat } from "./signatures";
import { inspectMediaStream } from "./stream-media";
import { resolveInlineSvgs } from "./svg/resolver";
import { SVG_VISUAL_PROPERTIES } from "./svg/styles";
import {
  SVG_BUDGETS,
  type SvgDiagnostic,
  type SvgPipelineResult,
  SvgStageError,
} from "./svg/types";

export interface PopupInspectionState {
  assets: Asset[];
  host: string;
  supported: boolean;
  scanned: boolean;
  error: string | null;
}

export interface PopupSession {
  inspect: (external?: boolean, expectedTabId?: number) => Promise<void>;
  clear: () => void;
  dispose: () => void;
  read: (asset: Asset) => Promise<Blob>;
  readThumbnail: (asset: Asset) => Promise<Blob>;
  verifyPreview: (asset: Asset) => Promise<void>;
  probeMediaMetadata: (asset: Asset) => Promise<void>;
  hasCachedSvg: (asset: Asset) => boolean;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  getTabHost: (
    expectedTabId?: number,
  ) => Promise<{ host: string; supported: boolean }>;
  permissionOrigin: (asset: Asset) => string | null;
  previewSource: (asset: Asset) => string | null;
  sourceDetails: (asset: Asset) => AssetSourceDetails | null;
  reportDimensions: (id: number, width: number, height: number) => void;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  inspectLargeGlb: (
    asset: Asset,
    signal: AbortSignal,
  ) => Promise<import("../workers/protocol").ModelInspection>;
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

function executeScriptWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new SessionOperationError("cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () =>
      finish(() => reject(new SessionOperationError("cancelled")));
    const timer = setTimeout(() => {
      finish(() => reject(new SessionOperationError("timeout")));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => finish(() => resolve(val)),
      (err) => finish(() => reject(err)),
    );
  });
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
): PopupSession {
  let activeTabId: number | null = null;
  let activeOrigin: string | null = null;
  let activeDocumentId: string | null = null;
  let nextId = 0;

  const scope = createOperationScope();
  const budget = createAssetSessionBudget();

  const assets = new Map<number, Asset>();
  const readers = new Map<
    number,
    () => Promise<{ blob: Blob; svg?: SvgPipelineResult }>
  >();
  const readCache = new Map<
    number,
    Promise<{ blob: Blob; svg?: SvgPipelineResult }>
  >();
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

  let state: PopupInspectionState = {
    assets: [],
    host: "",
    supported: true,
    scanned: false,
    error: null,
  };

  function emit(next: Partial<PopupInspectionState>) {
    state = { ...state, ...next };
    onChange(state);
  }

  function recordAttempt(id: number, attempt: AcquisitionAttempt) {
    const asset = assets.get(id);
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
    budget.clear();
    assets.clear();
    readers.clear();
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
    emit({ assets: [], scanned: false, error: null });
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
      const results = await executeScriptWithTimeout(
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
      const target = documentId
        ? { tabId, documentIds: [documentId] }
        : { tabId };
      const snapshot = parseDomSnapshot(rawResult);
      const timeOrigin =
        typeof rawResult?.timeOrigin === "number" &&
        Number.isFinite(rawResult.timeOrigin) &&
        rawResult.timeOrigin > 0
          ? rawResult.timeOrigin
          : null;
      const bridge =
        external && timeOrigin !== null ? { tabId, origin, timeOrigin } : null;
      const recordedUrls = new Map<string, number | undefined>();
      if (bridge) {
        try {
          const list = await executeScriptWithTimeout(
            requestRecordedResource({ ...bridge, action: "list" }),
            10000,
            op.signal,
          );
          for (const item of parseResourceMetadataList(list)) {
            recordedUrls.set(item.url, item.observedSize);
          }
        } catch {}
        if (!op.isCurrent()) return;
      }
      const observed = new Set(snapshot.urls.map((item) => item.url));
      for (const url of recordedUrls.keys()) {
        if (observed.has(url) || snapshot.urls.length >= MAX_ASSETS) continue;
        const item = parseDomImage({ url, source: "dom" });
        if (item) snapshot.urls.push(item);
      }
      const urls = new Map<string, number>();
      let inlineBytes = 0;
      let localBytes = 0;

      const mergeSources = (asset: Asset, sources: AssetSource[]) => [
        ...new Set([...asset.sources, ...sources]),
      ];

      function registerImage(item: DomImage): boolean {
        const advanced =
          item.classification && isAdvancedAsset(item.classification);
        if (
          advanced &&
          (!documentId ||
            new URL(item.url).origin !== origin ||
            !observed.has(item.url))
        )
          return false;
        const observedSize = recordedUrls.get(item.url) ?? item.observedSize;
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
            ...(observedSize && !existing.observedSize ? { observedSize } : {}),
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
          return true;
        }
        if (assets.size >= MAX_ASSETS) return false;
        let sameOrigin = false;
        try {
          sameOrigin = new URL(item.url).origin === check.origin;
        } catch {
          sameOrigin = false;
        }
        const id = ++nextId;
        const asset: Asset = {
          ...(item.classification ?? { format: "unknown", category: "image" }),
          id,
          name: item.name || assetFilename(new URL(item.url), "unknown"),
          ...(item.classification
            ? { formatConfidence: "inferred" as const }
            : {}),
          size: null,
          ...(observedSize ? { observedSize } : {}),
          ...(item.dimensions ? { dimensions: item.dimensions } : {}),
          readable: sameOrigin || external,
          sources: itemSources,
        };
        urls.set(item.url, id);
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
        if (advanced) {
          if (asset.format === "glb") glbSources.set(id, item.url);
          readers.set(id, async () => {
            const limit = maxBytesForFormat(asset.format);
            const response = await executeScriptWithTimeout(
              chrome.scripting.executeScript({
                target,
                func: readObservedResource,
                args: [item.url, limit, origin, false],
              }),
              10000,
              op.signal,
            );
            const body = response[0]?.result;
            if (!op.isCurrent()) throw new Error("unavailable");
            if (!body?.body) return processFetchedResult(body ?? {});
            const mime =
              body.mime?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
            const known = classifyAssetMimeType(mime);
            const format = asset.format;
            if (
              known?.format !== format &&
              !(!known && mime === "application/octet-stream")
            ) {
              throw new SvgStageError(
                "unsupported",
                "mime_classification",
                "export_restricted",
                "unsupported_mime",
              );
            }
            if (body.body.length > Math.ceil(limit / 3) * 4)
              throw new RangeError("body size");
            const bytes = base64Bytes(body.body);
            if (!bytes.length || bytes.length > limit)
              throw new RangeError("body size");
            const canonical =
              format === "glb"
                ? "model/gltf-binary"
                : format === "gltf"
                  ? "model/gltf+json"
                  : format === "ktx2"
                    ? "image/ktx2"
                    : format === "hdr"
                      ? "image/vnd.radiance"
                      : `font/${format}`;
            const blob = new Blob([bytes], { type: canonical });
            if (format === "glb" || format === "gltf")
              await assetWorker.run(
                { operation: "model.inspect", blob, format },
                op.signal,
              );
            else if (format === "hdr" || format === "ktx2")
              await assetWorker.run(
                { operation: "texture.inspect", blob, format },
                op.signal,
              );
            else if (isFontFormat(format))
              await inspectFontBlob(blob, format, op.signal);
            return { blob };
          });
          return true;
        }
        const imageHost =
          !sameOrigin && external ? hostPermissionPattern(item.url) : null;
        if (imageHost && observed.has(item.url))
          permissionOrigins.set(id, imageHost);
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
            if (bridge) {
              const recorded = await executeScriptWithTimeout(
                requestRecordedResource({
                  ...bridge,
                  action: "read",
                  url: targetUrl,
                }),
                29000,
                op.signal,
              ).catch(() => null);
              if (!op.isCurrent()) throw new Error("unavailable");
              const body = parseResourceBody(recorded);
              recordAttempt(
                id,
                describeRead(
                  "recorded_bridge",
                  body ? "available" : "unavailable",
                  body ?? undefined,
                ),
              );
              if (body) return processObservedResult(body, asset.format);
            }
            // Network-only candidates must not trigger a new request.
            if (!observed.has(targetUrl)) {
              return processFetchedResult({});
            }
            // Prefer existing grants to a known-unnecessary page CORS read.
            const permission = permissionOrigins.get(id);
            if (
              permission &&
              !extendedFormat(asset.format) &&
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
            const res = await executeScriptWithTimeout(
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
                asset.format,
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

      const mediaIds = new Map<string, number>();
      function registerMedia(item: DomMedia): boolean {
        const knownId = mediaIds.get(item.url);
        const existing =
          knownId === undefined ? undefined : assets.get(knownId);
        if (existing) {
          const next: Asset = {
            ...existing,
            ...(item.duration ? { duration: item.duration } : {}),
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            ...(item.poster ? { poster: item.poster } : {}),
            ...(item.observedSize ? { observedSize: item.observedSize } : {}),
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
        if (assets.size >= MAX_ASSETS) return false;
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
        assets.set(id, {
          id,
          name: url
            ? assetFilename(url, item.format)
            : `${item.category}-${id}`,
          category: item.category,
          ...(item.duration ? { duration: item.duration } : {}),
          format: item.format,
          size: null,
          ...(item.observedSize ? { observedSize: item.observedSize } : {}),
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
              const res = await executeScriptWithTimeout(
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
            if (bridge) {
              const response = await executeScriptWithTimeout(
                requestRecordedResource({
                  ...bridge,
                  action: "read",
                  url: url.href,
                  media: true,
                }),
                29000,
                op.signal,
              ).catch(() => null);
              if (!op.isCurrent()) throw new Error("unavailable");
              const body = parseResourceBody(response, true);
              if (body)
                return processObservedResult(
                  body,
                  item.format,
                  "media",
                  op.signal,
                );
            }
            const res = await executeScriptWithTimeout(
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
          const response = await executeScriptWithTimeout(
            chrome.scripting.executeScript({
              target,
              func: quickMediaSnapshot,
              args: [origin],
            }),
            5000,
            op.signal,
          );
          if (!op.isCurrent() || !response[0]?.result) return;
          const result = response[0].result;
          if (result.origin !== origin) return;
          let changed = false;
          const live = parseDomSnapshot(result);
          for (const item of live.urls) {
            observed.add(item.url);
            if (registerImage(item)) changed = true;
          }
          for (const item of live.media ?? []) {
            if (registerMedia(item)) changed = true;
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
              sources: ["data", item.source],
            });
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
          assets.set(id, {
            id,
            name: `blob-${id}`,
            format: "unknown",
            category: "image",
            size: null,
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            readable: sameOrigin,
            sources: ["blob", item.source],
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
              const res = await executeScriptWithTimeout(
                chrome.scripting.executeScript({
                  target,
                  func: readObservedResource,
                  args: [targetUrl, MAX_ASSET_BYTES, origin, false],
                }),
                10000,
                op.signal,
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              const data = res[0]?.result as
                | { mime?: unknown; body?: unknown; reason?: unknown }
                | undefined;
              return processFetchedResult(data ?? {});
            });
          }
        }
        urls.set(item.url, id);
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
        if (assets.size >= MAX_ASSETS || inlineSeen.has(code)) continue;
        const size = new TextEncoder().encode(code).length;
        const retained =
          size + (original ? new TextEncoder().encode(original).length : 0);
        if (inlineBytes + retained > MAX_INLINE_TOTAL) break;

        if (resolveDiagnostic) {
          inlineSeen.add(code);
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
  ): Promise<{ blob: Blob; svg?: SvgPipelineResult }> {
    const reader = readers.get(asset.id);
    if (!reader || !activeOrigin) throw new Error("unavailable");
    const op = scope.begin();
    let pending = readCache.get(asset.id);
    if (pending) budget.touch(`popup:${asset.id}`);
    while (!pending) {
      if (!op.isCurrent() || readers.get(asset.id) !== reader)
        throw new Error("unavailable");
      const reservation = budget.reserveRead(
        `popup:${asset.id}`,
        asset.size ?? maxBytesForFormat(asset.format),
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
      pending = reader()
        .then((result) => {
          if (
            !op.isCurrent() ||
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
    if (!op.isCurrent() || assets.get(asset.id)?.mediaStatus === "protected")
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
      if (!op.isCurrent()) throw new Error("unavailable");
      const animated = rasterInfo?.animated ?? current.animated;
      const category =
        animated === true ? "animation" : classification.category;
      const dimensions =
        rasterInfo && rasterInfo.width > 0 && rasterInfo.height > 0
          ? { width: rasterInfo.width, height: rasterInfo.height }
          : current.dimensions;
      const { diagnostic: _oldDiagnostic, mediaStatus, ...base } = current;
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
        ...(svg ? { status: svg.status } : { status: "ready" }),
        ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
      };
      if (
        current.formatConfidence !== "confirmed" ||
        current.format !== updated.format ||
        current.category !== updated.category ||
        current.size !== updated.size ||
        current.status !== updated.status ||
        !current.dimensions !== !updated.dimensions
      ) {
        assets.set(asset.id, updated);
        emit({ assets: [...assets.values()] });
      }
    }
    return result;
  }

  // All entry points (thumbnail, detail and batch) share status updates.
  async function readEntry(
    asset: Asset,
  ): Promise<{ blob: Blob; svg?: SvgPipelineResult }> {
    const revision = scope.revision;
    try {
      return await acquireEntry(asset);
    } finally {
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
    // DOM/CSS HTTP thumbnails must not trigger an additional body fetch.
    // Reuse validated bytes already acquired by an explicit detail read.
    if (
      (current.sources.includes("dom") ||
        current.sources.includes("background")) &&
      !current.sources.includes("data") &&
      !current.sources.includes("blob") &&
      !readCache.has(current.id)
    ) {
      throw new Error("unavailable");
    }
    return read(current);
  }

  async function verifyPreview(asset: Asset): Promise<void> {
    const current = assets.get(asset.id);
    // Only after Quick Mode ON and a visible native image preview.
    // The thumbnail queue bounds concurrency, not the total attempt count.
    if (
      !state.scanned ||
      !activeOrigin ||
      !current ||
      !observedHttp.get(asset.id)?.dom ||
      !canReadAsset(current) ||
      !canPreviewNative(current) ||
      isMediaCategory(current.category) ||
      !needsPreviewVerification(current) ||
      previewVerificationAttempts.has(asset.id)
    ) {
      return;
    }
    previewVerificationAttempts.add(asset.id);
    try {
      await read(current);
    } catch {
      // Keep the native preview and the shared reader's diagnostic.
    }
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
      asset.dimensions ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width * height > SVG_BUDGETS.maxDecodedPixels
    ) {
      return;
    }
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
        const results = await executeScriptWithTimeout(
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
    return requestImageDownload(url.href, current);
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
      const sample = await sampleGlbRanges(async (start, length, tag) => {
        const [reply] = await executeScriptWithTimeout(
          chrome.scripting.executeScript({
            target: { tabId, documentIds: [documentId] },
            func: fetchObservedGlbRange,
            args: [url, origin, start, length, tag],
          }),
          8000,
          signal,
        );
        return reply?.result ?? null;
      }, signal);
      return await assetWorker.run(
        { operation: "model.metadata.ranges", sample },
        signal,
      );
    } finally {
      reservation?.release();
      op.cancel();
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
    const streamFormat =
      format === "mp4" ||
      format === "mov" ||
      format === "m4a" ||
      format === "wav" ||
      format === "mp3"
        ? format
        : null;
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
        func: observedMediaChunk,
        args: [
          token,
          action,
          url,
          origin,
          expectedMime,
          MAX_STREAM_MEDIA_BYTES,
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
        await executeScriptWithTimeout(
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
      const response = await executeScriptWithTimeout(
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
            const response = await executeScriptWithTimeout(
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
        ["mp4", "mov", "m4a", "wav", "mp3"].includes(current.format) &&
        (current.size ?? current.observedSize ?? 0) > MAX_MEDIA_BYTES,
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
      if (source.size === null) throw new Error("media size unavailable");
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
    inspect,
    clear,
    dispose,
    read,
    readThumbnail,
    verifyPreview,
    probeMediaMetadata,
    inspectLargeMedia,
    inspectLargeGlb,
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
    reportDimensions,
    canDownloadOriginal,
    downloadOriginal,
    budgetSnapshot: () => budget.snapshot(),
  };
}
