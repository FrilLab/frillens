import type { Asset } from "../../types/asset";
import { createAssetBlob } from "./content";
import {
  canReadAsset,
  MAX_ASSETS,
  MAX_SESSION_MS,
  networkImage,
} from "./resource";

type ReadImage = NonNullable<ReturnType<typeof networkImage>>["read"];

export interface InspectionSession {
  start: () => void;
  stop: () => void;
  dispose: () => void;
  read: (asset: Asset) => Promise<Blob>;
}

export function createInspectionSession(
  onAssets: (assets: Asset[]) => void,
  onActive: (active: boolean) => void,
): InspectionSession {
  let active = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeOrigin: number | null = null;
  let nextId = 0;
  const assets: Asset[] = [];
  const urls = new Set<string>();
  const readers = new Map<number, ReadImage>();

  function accept(entry: unknown) {
    if (!active || timeOrigin === null || assets.length >= MAX_ASSETS) return;
    const image = networkImage(entry);
    if (!image || image.startedAt < timeOrigin || urls.has(image.url)) return;
    urls.add(image.url);
    const asset: Asset = {
      id: ++nextId,
      format: image.format,
      category: image.category,
      name: image.name,
      size: image.size,
    };
    assets.push(asset);
    if (canReadAsset(asset)) readers.set(asset.id, image.read);
  }

  function onRequest(entry: unknown) {
    const count = assets.length;
    accept(entry);
    if (assets.length !== count) onAssets([...assets]);
  }

  function stop() {
    generation += 1;
    active = false;
    timeOrigin = null;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    chrome.devtools.network.onRequestFinished.removeListener(onRequest);
    chrome.devtools.network.onNavigated.removeListener(stop);
    assets.length = 0;
    urls.clear();
    readers.clear();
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
    // A fixed expression only; no page strings are evaluated. Restrict the
    // existing Network log to the current document even if Preserve log is on.
    chrome.devtools.inspectedWindow.eval(
      "performance.timeOrigin",
      (result: unknown) => {
        if (!active || generation !== revision) return;
        if (
          typeof result !== "number" ||
          !Number.isFinite(result) ||
          result <= 0
        ) {
          stop();
          return;
        }
        timeOrigin = result;
        chrome.devtools.network.getHAR((log) => {
          if (!active || generation !== revision) return;
          // Read only image metadata, not headers, cookies or request bodies.
          for (const entry of log.entries.slice(-1000)) accept(entry);
          onAssets([...assets]);
        });
      },
    );
  }

  function read(asset: Asset): Promise<Blob> {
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
            resolve(createAssetBlob(content, encoding, asset.format));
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

  return { start, stop, dispose: stop, read };
}
