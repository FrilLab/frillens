import type { Asset, AssetFormat, AssetSource } from "../../types/asset";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import { SessionResourceBudget } from "../runtime/budget";
import { createOperationScope } from "../runtime/session";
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
import { DOM_SCAN, MAX_INLINE_TOTAL, parseDomSnapshot } from "./dom";
import { exportName } from "./export";
import { dataImage, MAX_LOCAL_TOTAL } from "./local";
import {
  createModelBlob,
  type DependencyResolver,
  type ExtractedModelTextureFile,
  extractEmbeddedModelTextures,
  inspectModel,
  isModelFormat,
  sniffModelFormat,
} from "./model";
import { type BuiltModelPackage, buildModelPackageZip } from "./package";
import {
  findRecordedResource,
  readRecordedBody,
  responseUnavailable,
} from "./recorded-resource";
import {
  canReadAsset,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_MODEL_BYTES,
  MAX_SESSION_MS,
  maxBytesForFormat,
  type NetworkBinaryBuffer,
  type NetworkImage,
  networkAmbiguousCandidate,
  networkBinaryBufferCandidate,
  networkImage,
} from "./resource";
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
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  modelDetails: (asset: Asset, blob: Blob) => Promise<ModelDetails>;
  modelPackage?: (asset: Asset, blob: Blob) => Promise<BuiltModelPackage>;
  extractModelTextures?: (
    asset: Asset,
    blob: Blob,
  ) => Promise<ExtractedModelTextureFile[]>;
  textureDetails: (asset: Asset, blob: Blob) => Promise<TextureMetadata>;
  budgetSnapshot?: () => ReturnType<SessionResourceBudget["snapshot"]>;
}

export function createInspectionSession(
  onAssets: (assets: Asset[]) => void,
  onActive: (active: boolean) => void,
): InspectionSession {
  let active = false;
  let timeOrigin: number | null = null;
  let documentOrigin: string | null = null;
  let sessionDeadline = 0;
  let nextId = 0;
  let scanning = false;
  let inlineBytes = 0;
  let localBytes = 0;
  let localQueue: Promise<unknown> = Promise.resolve();
  let activeScanOp: ReturnType<typeof scope.begin> | null = null;

  const scope = createOperationScope();
  const budget = new SessionResourceBudget();

  const assets = new Map<number, Asset>();
  const urls = new Map<string, number>();
  const pending = new Map<string, AssetSource[]>();
  const ambiguousNetwork = new Map<string, NetworkImage>();
  const recordedBuffers = new Map<string, NetworkBinaryBuffer>();
  const modelDepUrls = new Map<number, Map<string, string>>();
  const networkMeta = new Map<number, { startedAt: number }>();
  const inline = new Set<string>();
  const readers = new Map<number, ReadImage>();
  const localReaders = new Map<number, () => Promise<Blob>>();
  const readCache = new Map<number, Promise<Blob>>();
  const svgPipelines = new Map<number, SvgPipelineResult>();

  function publish() {
    onAssets([...assets.values()]);
  }

  function mergeSources(asset: Asset, sources: AssetSource[]) {
    return [...new Set([...asset.sources, ...sources])];
  }

  function registerNetworkCandidate(
    image: NetworkImage,
    extraSources: AssetSource[] = [],
  ) {
    const existingId = urls.get(image.url);
    const existing =
      existingId === undefined ? undefined : assets.get(existingId);
    if (!existing && assets.size >= MAX_ASSETS) return;
    const sources: AssetSource[] = [
      "network",
      ...extraSources,
      ...(pending.get(image.url) ?? []),
    ];
    pending.delete(image.url);
    const maxBytes = maxBytesForFormat(image.format);
    // Network HAR responses with unknown content.size are still readable up to format cap.
    const readable =
      image.size === null || (image.size > 0 && image.size <= maxBytes);
    const prevMeta = existing ? networkMeta.get(existing.id) : undefined;
    const isFreshRevision =
      Boolean(existing) &&
      readable &&
      prevMeta !== undefined &&
      prevMeta.startedAt !== image.startedAt;
    const revision = isFreshRevision
      ? (existing?.revision ?? 1) + 1
      : (existing?.revision ?? 1);

    const asset: Asset = {
      id: existing?.id ?? ++nextId,
      format: image.format,
      category: image.category,
      name: image.name,
      size: image.size,
      readable,
      revision,
      ...(image.formatConfidence
        ? { formatConfidence: image.formatConfidence }
        : {}),
      ...(existing?.dimensions ? { dimensions: existing.dimensions } : {}),
      sources: existing ? mergeSources(existing, sources) : sources,
    };
    // Preserve an already readable response if a later duplicate has no body.
    if (existing && readers.has(existing.id) && !canReadAsset(asset)) {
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
    networkMeta.set(asset.id, { startedAt: image.startedAt });
    assets.set(asset.id, asset);
    if (readable) readers.set(asset.id, image.read);
  }

  function accept(entry: unknown) {
    if (!active || timeOrigin === null) return;
    const image = networkImage(entry);
    if (image) {
      // Allow 50ms sub-millisecond clock rounding between HAR ISO timestamps and performance.timeOrigin.
      if (image.startedAt < Math.floor(timeOrigin) - 50) return;
      registerNetworkCandidate(image);
      return;
    }
    const binCandidate = networkBinaryBufferCandidate(entry);
    if (binCandidate && binCandidate.startedAt >= Math.floor(timeOrigin) - 50) {
      if (
        recordedBuffers.size < MAX_ASSETS ||
        recordedBuffers.has(binCandidate.url)
      ) {
        recordedBuffers.set(binCandidate.url, binCandidate);
      }
      return;
    }
    const ambiguous = networkAmbiguousCandidate(entry);
    if (ambiguous && ambiguous.startedAt >= Math.floor(timeOrigin) - 50) {
      const pendingSources = pending.get(ambiguous.url);
      if (pendingSources) {
        registerNetworkCandidate(ambiguous, pendingSources);
      } else if (
        ambiguousNetwork.size < MAX_ASSETS ||
        ambiguousNetwork.has(ambiguous.url)
      ) {
        ambiguousNetwork.set(ambiguous.url, ambiguous);
      }
    }
  }

  function onRequest(entry: unknown) {
    accept(entry);
    publish();
  }

  function scan() {
    if (!active || timeOrigin === null || scanning) return;
    scanning = true;
    const scanOp = scope.begin();
    activeScanOp = scanOp;
    const ownedTimer = scanOp.setTimeout(() => {
      if (activeScanOp === scanOp) {
        activeScanOp = null;
        scanning = false;
        scanOp.cancel();
      }
    }, 10000);
    chrome.devtools.inspectedWindow.eval(
      DOM_SCAN,
      (result: unknown, exceptionInfo: unknown) => {
        if (!active || !scanOp.isCurrent() || activeScanOp !== scanOp) {
          return;
        }
        scanOp.clearTimeout(ownedTimer);
        activeScanOp = null;
        scanning = false;
        if (exceptionInfo) return;
        const snapshot = parseDomSnapshot(result);
        for (const item of snapshot.urls) {
          const itemSources: AssetSource[] = item.sources ?? [item.source];
          const id = urls.get(item.url);
          const existing = id === undefined ? undefined : assets.get(id);
          if (existing) {
            assets.set(existing.id, {
              ...existing,
              ...(item.dimensions && !existing.dimensions
                ? { dimensions: item.dimensions }
                : {}),
              sources: mergeSources(existing, itemSources),
            });
            continue;
          }
          if (!item.classification) {
            const amb = ambiguousNetwork.get(item.url);
            if (amb) {
              ambiguousNetwork.delete(item.url);
              registerNetworkCandidate(amb, itemSources);
              continue;
            }
            if (pending.size < MAX_ASSETS || pending.has(item.url)) {
              pending.set(item.url, [
                ...new Set([...(pending.get(item.url) ?? []), ...itemSources]),
              ]);
            }
            continue;
          }
          if (assets.size >= MAX_ASSETS) continue;
          const asset: Asset = {
            ...item.classification,
            id: ++nextId,
            name: item.name,
            size: null,
            readable:
              typeof chrome.devtools.inspectedWindow.getResources ===
              "function",
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            sources: itemSources,
          };
          urls.set(item.url, asset.id);
          assets.set(asset.id, asset);
        }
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
              const blob = dataImage(item.url);
              const classification = classifyAssetMimeType(blob.type);
              if (!classification) continue;
              assets.set(id, {
                ...classification,
                id,
                name: `data-${id}.${classification.format}`,
                size: blob.size,
                readable: true,
                ...(item.dimensions ? { dimensions: item.dimensions } : {}),
                sources: ["data", item.source],
              });
              localReaders.set(id, async () => {
                if (classification.format === "svg") {
                  const pipeline = createSvgPipelineFromBytes(
                    new Uint8Array(await blob.arrayBuffer()),
                    MAX_ASSET_BYTES,
                  );
                  svgPipelines.set(id, pipeline);
                  return pipeline.previewBlob;
                }
                return blob;
              });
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
            localReaders.set(id, () =>
              readLocalBlob(item.url, () => active && scanOp.isCurrent()),
            );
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
      },
    );
  }

  function stop() {
    scope.invalidate();
    activeScanOp = null;
    documentOrigin = null;
    sessionDeadline = 0;
    active = false;
    scanning = false;
    inlineBytes = 0;
    localBytes = 0;
    timeOrigin = null;
    chrome.devtools.network.onRequestFinished.removeListener(onRequest);
    chrome.devtools.network.onNavigated.removeListener(onNavigated);
    budget.clear();
    assets.clear();
    urls.clear();
    pending.clear();
    ambiguousNetwork.clear();
    recordedBuffers.clear();
    modelDepUrls.clear();
    networkMeta.clear();
    inline.clear();
    readers.clear();
    localReaders.clear();
    readCache.clear();
    svgPipelines.clear();
    onAssets([]);
    onActive(false);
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
    stop();
    if (deadline <= Date.now()) return;
    active = true;
    sessionDeadline = deadline;
    const op = scope.begin();
    onActive(true);
    chrome.devtools.network.onRequestFinished.addListener(onRequest);
    chrome.devtools.network.onNavigated.addListener(onNavigated);
    scope.setTimeout(stop, Math.max(0, deadline - Date.now()));
    chrome.devtools.inspectedWindow.eval(
      "({ timeOrigin: performance.timeOrigin, origin: location.origin })",
      (result: unknown, exceptionInfo: unknown) => {
        if (!active || !op.isCurrent()) return;
        const origin =
          typeof result === "object" && result !== null
            ? (result as Record<string, unknown>).timeOrigin
            : undefined;
        if (
          exceptionInfo ||
          typeof origin !== "number" ||
          !Number.isFinite(origin) ||
          origin <= 0
        ) {
          stop();
          return;
        }
        documentOrigin = httpOrigin((result as Record<string, unknown>).origin);
        if (expectedOrigin && documentOrigin !== expectedOrigin) {
          stop();
          return;
        }
        timeOrigin = origin;
        chrome.devtools.network.getHAR((log) => {
          if (!active || !op.isCurrent()) return;
          const entries = Array.isArray(log?.entries) ? log.entries : [];
          for (const entry of entries.slice(-1000)) accept(entry);
          publish();
          scan();
        });
      },
    );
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
      const { diagnostic: _oldDiagnostic, ...base } = current;
      const animated = rasterInfo?.animated ?? current.animated;
      const category =
        animated === true ? "animation" : classification.category;
      const dimensions =
        rasterInfo && rasterInfo.width > 0 && rasterInfo.height > 0
          ? { width: rasterInfo.width, height: rasterInfo.height }
          : current.dimensions;
      const updated: Asset = {
        ...base,
        ...classification,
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
        !current.dimensions !== !updated.dimensions
      ) {
        assets.set(asset.id, updated);
        publish();
      }
    }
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
  ): Promise<Blob> {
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
            if (!active || !op.isCurrent()) {
              throw new Error("unavailable");
            }
            const blob = await local();
            if (!active || !op.isCurrent()) {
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
              if (
                cls &&
                cls.format !== "svg" &&
                cls.format !== "unknown" &&
                !isModelFormat(cls.format) &&
                !isTextureFormat(cls.format)
              ) {
                rasterInfo = parseRasterDimensions(
                  new Uint8Array(await blob.arrayBuffer()),
                  cls.format,
                );
              }
            }
            commitBlobToBudget(asset.id, blob, svg);
            updateAssetAfterRead(asset, blob, svg, rasterInfo);
            return blob;
          });
        localQueue = task;
        return await task;
      }
      const reader = readers.get(asset.id);
      const isCurrent = () => active && op.isCurrent();
      if (!isCurrent() || !canReadAsset(assets.get(asset.id) ?? asset)) {
        throw responseUnavailable("missing_response_body");
      }
      const targetUrl = [...urls].find(([, id]) => id === asset.id)?.[0];
      let body: { content: string; encoding: string } | undefined;
      if (reader) {
        try {
          body = await readRecordedBody(reader, isCurrent);
        } catch (error) {
          if (
            !isCurrent() ||
            !(error instanceof SvgStageError) ||
            error.diagnostic.status !== "source_unavailable" ||
            !targetUrl ||
            isModelFormat(asset.format) ||
            isTextureFormat(asset.format)
          ) {
            throw error;
          }
        }
      }
      if (
        !body &&
        targetUrl &&
        !isModelFormat(asset.format) &&
        !isTextureFormat(asset.format)
      ) {
        const fallback = await findRecordedResource(targetUrl, isCurrent);
        body = await readRecordedBody(fallback, isCurrent);
      }
      if (!body || !isCurrent()) {
        throw responseUnavailable("missing_response_body");
      }
      const { content, encoding } = body;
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
      if (format === "unknown") {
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
        if (!sniffed) throw new Error("unsupported");
        format = sniffed;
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

  async function read(asset: Asset): Promise<Blob> {
    if (!active) throw new Error("unavailable");
    const op = scope.begin();
    let pendingRead = readCache.get(asset.id);
    if (pendingRead) {
      budget.touch(`asset:${asset.id}`);
      return pendingRead;
    }
    pendingRead = readUncached(asset, op).catch((error) => {
      if (active && op.isCurrent()) {
        readCache.delete(asset.id);
        recordReadError(asset, error);
      }
      throw error;
    });
    readCache.set(asset.id, pendingRead);
    return pendingRead;
  }

  async function inspectSvg(asset: Asset): Promise<SvgPipelineResult | null> {
    const existing = svgPipelines.get(asset.id);
    if (existing) return existing;
    const blob = await read(asset);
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

  async function modelDetails(asset: Asset, blob: Blob): Promise<ModelDetails> {
    if (!isModelFormat(asset.format)) throw new Error("not a model");
    const base = [...urls].find(([, id]) => id === asset.id)?.[0];
    const bytes = new Uint8Array(await blob.arrayBuffer());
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
      const ambig = ambiguousNetwork.get(href);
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
    const details = inspectModel(bytes, asset.format, {
      resolveDependency: resolveDep,
    });
    modelDepUrls.set(asset.id, resolvedTargets);
    return details;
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
        const ambig = ambiguousNetwork.get(href);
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
  ): Promise<TextureMetadata> {
    if (!isTextureFormat(asset.format)) throw new Error("not a texture");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return inspectTexture(bytes, asset.format);
  }

  return {
    start,
    stop,
    dispose: stop,
    scan,
    read,
    inspectSvg,
    modelDetails,
    modelPackage,
    extractModelTextures,
    textureDetails,
    budgetSnapshot: () => budget.snapshot(),
  };
}
