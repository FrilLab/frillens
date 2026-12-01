import type { Asset, AssetSource } from "../../types/asset";
import type { ModelDetails, TextureMetadata } from "../../types/model";
import { readLocalBlob } from "./blob-reader";
import { classifyAssetMimeType } from "./classify";
import { createAssetBlob } from "./content";
import { DOM_SCAN, MAX_INLINE_TOTAL, parseDomSnapshot } from "./dom";
import { dataImage, MAX_LOCAL_TOTAL } from "./local";
import { createModelBlob, inspectModel, isModelFormat } from "./model";
import {
  canReadAsset,
  MAX_ASSETS,
  MAX_SESSION_MS,
  networkImage,
} from "./resource";
import { resolveInlineSvgs } from "./svg-resolver";
import { createTextureBlob, inspectTexture, isTextureFormat } from "./texture";

type ReadImage = NonNullable<ReturnType<typeof networkImage>>["read"];

export interface InspectionSession {
  start: () => void;
  stop: () => void;
  dispose: () => void;
  scan: () => void;
  read: (asset: Asset) => Promise<Blob>;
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
    const asset: Asset = {
      id: existing?.id ?? ++nextId,
      format: image.format,
      category: image.category,
      name: image.name,
      size: image.size,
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
    if (canReadAsset(asset)) readers.set(asset.id, image.read);
  }

  function onRequest(entry: unknown) {
    accept(entry);
    publish();
  }

  function scan() {
    if (!active || timeOrigin === null || scanning) return;
    scanning = true;
    const revision = generation;
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      if (generation === revision) scanning = false;
    }, 10000);
    chrome.devtools.inspectedWindow.eval(
      DOM_SCAN,
      (result: unknown, exceptionInfo: unknown) => {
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
                ...(item.dimensions ? { dimensions: item.dimensions } : {}),
                sources: ["data", item.source],
              });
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
          const { code, original, name } = resolved;
          if (assets.size >= MAX_ASSETS || inline.has(code)) continue;
          const size = new TextEncoder().encode(code).length;
          const retained =
            size + (original ? new TextEncoder().encode(original).length : 0);
          if (inlineBytes + retained > MAX_INLINE_TOTAL) break;
          try {
            createAssetBlob(code, "", "svg");
          } catch {
            continue;
          }
          inline.add(code);
          inlineBytes += retained;
          const asset: Asset = {
            id: ++nextId,
            format: "svg",
            category: "vector",
            name: name ?? `inline-${nextId}.svg`,
            ...(original ? { svgOriginal: original } : {}),
            size,
            sources: ["inline"],
          };
          assets.set(asset.id, asset);
          readers.set(asset.id, (callback) => callback(code, ""));
        }
        publish();
      },
    );
  }

  function stop() {
    generation += 1;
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
    chrome.devtools.network.onNavigated.removeListener(stop);
    assets.clear();
    urls.clear();
    pending.clear();
    inline.clear();
    readers.clear();
    localReaders.clear();
    onAssets([]);
    onActive(false);
  }

  function start() {
    stop();
    active = true;
    const revision = generation;
    onActive(true);
    chrome.devtools.network.onRequestFinished.addListener(onRequest);
    chrome.devtools.network.onNavigated.addListener(stop);
    timer = setTimeout(stop, MAX_SESSION_MS);
    chrome.devtools.inspectedWindow.eval(
      "({ timeOrigin: performance.timeOrigin })",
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

  async function read(asset: Asset): Promise<Blob> {
    const local = localReaders.get(asset.id);
    if (active && local) {
      const current = generation;
      const task = localQueue
        .catch(() => undefined)
        .then(async () => {
          if (!active || generation !== current) throw new Error("unavailable");
          const blob = await local();
          if (!active || generation !== current) throw new Error("unavailable");
          return blob;
        });
      localQueue = task;
      return task;
    }
    const reader = readers.get(asset.id);
    const revision = generation;
    if (!active || !reader) return Promise.reject(new Error("unavailable"));
    return new Promise((resolve, reject) => {
      let expired = false;
      const timeout = setTimeout(() => {
        expired = true;
        reject(new Error("timeout"));
      }, 10000);
      try {
        reader((content, encoding) => {
          clearTimeout(timeout);
          if (expired) return;
          if (!active || generation !== revision) {
            reject(new Error("unavailable"));
            return;
          }
          try {
            if (asset.format === "unknown") throw new Error("unsupported");
            resolve(
              isModelFormat(asset.format)
                ? createModelBlob(content, encoding, asset.format)
                : isTextureFormat(asset.format)
                  ? createTextureBlob(content, encoding, asset.format)
                  : createAssetBlob(content, encoding, asset.format),
            );
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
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
    modelDetails,
    textureDetails,
  };
}
