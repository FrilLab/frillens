import type { Asset, AssetSource } from "../../types/asset";
import type { AssetDomContext } from "../../types/semantic";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import { type OperationHandle, withOperationTimeout } from "../runtime/session";
import { MAX_DISCOVERY_ASSETS } from "./discovery-budget";
import { isLocalBlobUrl, MAX_LOCAL_TOTAL } from "./local";
import { buildLocalDataAsset } from "./popup-svg-sprites";
import { MAX_ASSET_BYTES, maxBytesForFormat } from "./resource";
import {
  processFetchedResult,
  processObservedBlobModel,
  readObservedResource,
} from "./resource-reader";
import type { SvgPipelineResult } from "./svg/types";

export interface LocalAssetCandidate {
  url: string;
  source: "dom" | "background";
  sources?: ("dom" | "background")[];
  modelReference?: true;
  dimensions?: { width: number; height: number };
  domContext?: AssetDomContext;
}

export interface LocalAssetRegistrarContext {
  op: OperationHandle;
  tabId: number;
  documentId: string | null;
  origin: string;
  target: chrome.scripting.InjectionTarget;
  selected: { images: boolean; models: boolean };
  assets: Map<number, Asset>;
  urls: Map<string, number>;
  sourceIdentities: Map<number, string>;
  domContexts: Map<number, AssetDomContext>;
  svgPipelines: Map<number, SvgPipelineResult>;
  observedBlobs: Map<number, { url: string; model: boolean }>;
  readers: Map<
    number,
    () => Promise<{
      blob: Blob;
      svg?: SvgPipelineResult;
      advancedMetadata?: Asset["advancedMetadata"];
      modelPreview?: Extract<
        import("./advanced-inspection").AdvancedPreview,
        { kind: "model" }
      >;
    }>
  >;
  getActiveTabId: () => number | null;
  getActiveDocumentId: () => string | null;
  getDocumentScope: () => QuickDocumentScope | null;
  assertCurrentDocument: (
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) => Promise<void>;
  allocateId: () => number;
  setDiscoveryLimitReached: () => void;
}

const mergeSources = (asset: Asset, sources: AssetSource[]) => [
  ...new Set([...asset.sources, ...sources]),
];

export function createLocalAssetRegistrar(ctx: LocalAssetRegistrarContext) {
  let localBytes = 0;

  return function registerLocal(item: LocalAssetCandidate): boolean {
    if (item.modelReference ? !ctx.selected.models : !ctx.selected.images)
      return false;
    const existingId = ctx.urls.get(item.url);
    const existing =
      existingId === undefined ? undefined : ctx.assets.get(existingId);
    if (existing) {
      let changed = false;
      if (item.domContext && !ctx.domContexts.has(existing.id)) {
        ctx.domContexts.set(existing.id, item.domContext);
        changed = true;
      }
      const next: Asset = {
        ...existing,
        ...(item.dimensions && !existing.dimensions
          ? { dimensions: item.dimensions }
          : {}),
        sources: mergeSources(existing, item.sources ?? [item.source]),
      };
      if (JSON.stringify(next) !== JSON.stringify(existing)) {
        ctx.assets.set(existing.id, next);
        changed = true;
      }
      return changed;
    }
    if (ctx.assets.size >= MAX_DISCOVERY_ASSETS) {
      ctx.setDiscoveryLimitReached();
      return false;
    }
    if (localBytes + item.url.length > MAX_LOCAL_TOTAL) {
      return false;
    }
    const id = ctx.allocateId();
    if (item.url.startsWith("data:")) {
      const built = buildLocalDataAsset(id, item);
      if (!built || !ctx.op.isCurrent()) return false;
      if (built.svg) ctx.svgPipelines.set(id, built.svg);
      ctx.assets.set(id, built.asset);
      if (item.domContext) ctx.domContexts.set(id, item.domContext);
      if (built.blob) {
        const { blob, svg } = built;
        ctx.readers.set(id, () =>
          Promise.resolve(svg ? { blob, svg } : { blob }),
        );
      }
    } else if (isLocalBlobUrl(item.url)) {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(item.url).origin === ctx.origin;
      } catch {
        sameOrigin = false;
      }
      const model = item.modelReference === true;
      if (model && (!sameOrigin || !ctx.documentId)) return false;
      ctx.assets.set(id, {
        id,
        name: `blob-${id}`,
        format: "unknown",
        category: model ? "model" : "image",
        size: null,
        ...(item.dimensions ? { dimensions: item.dimensions } : {}),
        readable: sameOrigin,
        sources: ["blob", ...(item.sources ?? [item.source])],
      });
      if (item.domContext) ctx.domContexts.set(id, item.domContext);
      if (sameOrigin) {
        ctx.observedBlobs.set(id, { url: item.url, model });
        const targetTabId = ctx.tabId;
        const targetDocId = ctx.documentId;
        const targetUrl = item.url;
        ctx.readers.set(id, async () => {
          if (
            !ctx.op.isCurrent() ||
            ctx.getActiveTabId() !== targetTabId ||
            ctx.getActiveDocumentId() !== targetDocId
          ) {
            throw new Error("unavailable");
          }
          const selectedDocument = ctx.getDocumentScope();
          if (model) {
            if (!selectedDocument) throw new Error("unavailable");
            await ctx.assertCurrentDocument(selectedDocument, ctx.op.signal);
          }
          const res = await withOperationTimeout(
            chrome.scripting.executeScript({
              target: ctx.target,
              func: readObservedResource,
              args: [
                targetUrl,
                model ? maxBytesForFormat("glb") : MAX_ASSET_BYTES,
                ctx.origin,
                false,
                null,
                model,
              ],
            }),
            10000,
            ctx.op.signal,
          );
          if (!ctx.op.isCurrent()) throw new Error("unavailable");
          if (model && selectedDocument)
            await ctx.assertCurrentDocument(selectedDocument, ctx.op.signal);
          const data = res[0]?.result as
            | { mime?: unknown; body?: unknown; reason?: unknown }
            | undefined;
          return model
            ? processObservedBlobModel(
                data ?? {},
                maxBytesForFormat("glb"),
                ctx.op.signal,
              )
            : processFetchedResult(data ?? {});
        });
      }
    } else {
      return false;
    }
    ctx.urls.set(item.url, id);
    ctx.sourceIdentities.set(id, `resource:${item.url}`);
    localBytes += item.url.length;
    return true;
  };
}
