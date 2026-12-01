import type { Asset, AssetSource } from "../../types/asset";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import { readLocalBlob } from "./blob-reader";
import { classifyAssetMimeType } from "./classify";
import {
  createAssetBlob,
  createSvgPipeline,
  createSvgPipelineFromBytes,
  sniffImageFormat,
} from "./content";
import { DOM_SCAN, MAX_INLINE_TOTAL, parseDomSnapshot } from "./dom";
import { exportName } from "./export";
import { dataImage, MAX_LOCAL_TOTAL } from "./local";
import { createModelBlob, inspectModel, isModelFormat } from "./model";
import {
  findRecordedResource,
  readRecordedBody,
  responseUnavailable,
} from "./recorded-resource";
import {
  canReadAsset,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  MAX_SESSION_MS,
  networkImage,
} from "./resource";
import { resolveInlineSvgs } from "./svg/resolver";
import {
  type SvgDiagnostic,
  type SvgPipelineResult,
  SvgStageError,
} from "./svg/types";
import { createTextureBlob, inspectTexture, isTextureFormat } from "./texture";

type ReadImage = NonNullable<ReturnType<typeof networkImage>>["read"];

export interface InspectionSession {
  start: () => void;
  stop: () => void;
  dispose: () => void;
  scan: () => void;
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  modelDetails: (asset: Asset, blob: Blob) => Promise<ModelDetails>;
  textureDetails: (asset: Asset, blob: Blob) => Promise<TextureMetadata>;
}

export function createInspectionSession(
  onAssets: (assets: Asset[]) => void,
  onActive: (active: boolean) => void,
): InspectionSession {
  let active = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let timeOrigin: number | null = null;
  let documentOrigin: string | null = null;
  let sessionDeadline = 0;
  let scanSequence = 0;
  let nextId = 0;
  let scanning = false;
  let inlineBytes = 0;
  let localBytes = 0;
  let localQueue: Promise<unknown> = Promise.resolve();
  const assets = new Map<number, Asset>();
  const urls = new Map<string, number>();
  const pending = new Map<string, AssetSource[]>();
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

  function accept(entry: unknown) {
    if (!active || timeOrigin === null) return;
    const image = networkImage(entry);
    // Allow 50ms sub-millisecond clock rounding between HAR ISO timestamps and performance.timeOrigin.
    if (!image || image.startedAt < Math.floor(timeOrigin) - 50) return;
    const existingId = urls.get(image.url);
    const existing =
      existingId === undefined ? undefined : assets.get(existingId);
    if (!existing && assets.size >= MAX_ASSETS) return;
    const sources: AssetSource[] = [
      "network",
      ...(pending.get(image.url) ?? []),
    ];
    // Network HAR responses with unknown content.size are still readable up to MAX_ASSET_BYTES.
    const readable =
      image.size === null || (image.size > 0 && image.size <= MAX_ASSET_BYTES);
    const asset: Asset = {
      id: existing?.id ?? ++nextId,
      format: image.format,
      category: image.category,
      name: image.name,
      size: image.size,
      readable,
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
    urls.set(image.url, asset.id);
    assets.set(asset.id, asset);
    if (readable) readers.set(asset.id, image.read);
  }

  function onRequest(entry: unknown) {
    accept(entry);
    publish();
  }

  function scan() {
    if (!active || timeOrigin === null || scanning) return;
    scanning = true;
    const revision = generation;
    const sequence = ++scanSequence;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      if (generation === revision && sequence === scanSequence) {
        scanning = false;
        scanSequence += 1;
        scanTimer = undefined;
      }
    }, 10000);
    chrome.devtools.inspectedWindow.eval(
      DOM_SCAN,
      (result: unknown, exceptionInfo: unknown) => {
        if (!active || generation !== revision || sequence !== scanSequence) {
          return;
        }
        if (scanTimer !== undefined) {
          clearTimeout(scanTimer);
          scanTimer = undefined;
        }
        if (!active || generation !== revision) return;
        scanning = false;
        if (exceptionInfo) return;
        const snapshot = parseDomSnapshot(result);
        for (const item of snapshot.urls) {
          const id = urls.get(item.url);
          const existing = id === undefined ? undefined : assets.get(id);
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
          if (!item.classification) {
            if (pending.size < MAX_ASSETS || pending.has(item.url)) {
              pending.set(item.url, [
                ...new Set([...(pending.get(item.url) ?? []), item.source]),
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
              typeof chrome.devtools.inspectedWindow.getResources === "function",
            ...(item.dimensions ? { dimensions: item.dimensions } : {}),
            sources: [item.source],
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
              readLocalBlob(item.url, () => active && generation === revision),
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
    generation += 1;
    scanSequence += 1;
    documentOrigin = null;
    sessionDeadline = 0;
    active = false;
    scanning = false;
    inlineBytes = 0;
    localBytes = 0;
    timeOrigin = null;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    scanTimer = undefined;
    chrome.devtools.network.onRequestFinished.removeListener(onRequest);
    chrome.devtools.network.onNavigated.removeListener(onNavigated);
    assets.clear();
    urls.clear();
    pending.clear();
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
    const revision = generation;
    onActive(true);
    chrome.devtools.network.onRequestFinished.addListener(onRequest);
    chrome.devtools.network.onNavigated.addListener(onNavigated);
    timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
    chrome.devtools.inspectedWindow.eval(
      "({ timeOrigin: performance.timeOrigin, origin: location.origin })",
      (result: unknown, exceptionInfo: unknown) => {
        if (!active || generation !== revision) return;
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
        documentOrigin = httpOrigin(
          (result as Record<string, unknown>).origin,
        );
        if (expectedOrigin && documentOrigin !== expectedOrigin) {
          stop();
          return;
        }
        timeOrigin = origin;
        chrome.devtools.network.getHAR((log) => {
          if (!active || generation !== revision) return;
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
  ) {
    if (svg) svgPipelines.set(asset.id, svg);
    const current = assets.get(asset.id);
    const classification = classifyAssetMimeType(blob.type);
    if (current && classification) {
      const { diagnostic: _oldDiagnostic, ...base } = current;
      const updated: Asset = {
        ...base,
        ...classification,
        formatConfidence: "confirmed",
        name: exportName(current, blob),
        size: blob.size,
        status: svg ? svg.status : "ready",
        ...(svg?.diagnostic ? { diagnostic: svg.diagnostic } : {}),
      };
      if (
        current.formatConfidence !== "confirmed" ||
        current.format !== updated.format ||
        current.size !== updated.size ||
        current.status !== updated.status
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

  async function readUncached(asset: Asset, revision: number): Promise<Blob> {
    const local = localReaders.get(asset.id);
    if (active && local) {
      const task = localQueue
        .catch(() => undefined)
        .then(async () => {
          if (!active || generation !== revision)
            throw new Error("unavailable");
          const blob = await local();
          if (!active || generation !== revision)
            throw new Error("unavailable");
          let svg = svgPipelines.get(asset.id);
          if (!svg && blob.type === "image/svg+xml") {
            svg = createSvgPipelineFromBytes(
              new Uint8Array(await blob.arrayBuffer()),
              MAX_ASSET_BYTES,
            );
          }
          updateAssetAfterRead(asset, blob, svg);
          return blob;
        });
      localQueue = task;
      return task;
    }
    const reader = readers.get(asset.id);
    const isCurrent = () => active && generation === revision;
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
      updateAssetAfterRead(asset, blob);
      return blob;
    }
    if (isTextureFormat(asset.format)) {
      const blob = createTextureBlob(content, encoding, asset.format);
      updateAssetAfterRead(asset, blob);
      return blob;
    }
    let format = asset.format;
    if (format === "unknown") {
      const bytes =
        encoding === "base64"
          ? Uint8Array.from(atob(content.replace(/\\s+/g, "")), (c) =>
              c.charCodeAt(0),
            )
          : new TextEncoder().encode(content);
      const sniffed = sniffImageFormat(bytes);
      if (!sniffed) throw new Error("unsupported");
      format = sniffed;
    }
    if (format === "svg") {
      const pipeline =
        svgPipelines.get(asset.id) ??
        createSvgPipeline(content, encoding, MAX_ASSET_BYTES);
      updateAssetAfterRead(asset, pipeline.previewBlob, pipeline);
      return pipeline.previewBlob;
    }
    const blob = createAssetBlob(content, encoding, format);
    updateAssetAfterRead(asset, blob);
    return blob;
  }

  async function read(asset: Asset): Promise<Blob> {
    if (!active) throw new Error("unavailable");
    const revision = generation;
    let pendingRead = readCache.get(asset.id);
    if (!pendingRead) {
      pendingRead = readUncached(asset, revision).catch((error) => {
        if (active && generation === revision) {
          readCache.delete(asset.id);
          recordReadError(asset, error);
        }
        throw error;
      });
      readCache.set(asset.id, pendingRead);
    }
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

  async function modelDetails(asset: Asset, blob: Blob): Promise<ModelDetails> {
    if (!isModelFormat(asset.format)) throw new Error("not a model");
    const base = [...urls].find(([, id]) => id === asset.id)?.[0];
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return inspectModel(bytes, asset.format, (uri) => {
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
        const id = urls.get(target.href);
        const entry = id === undefined ? undefined : assets.get(id);
        return entry && entry.category !== "model" ? entry.name : null;
      } catch {
        return null;
      }
    });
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
    textureDetails,
  };
}
