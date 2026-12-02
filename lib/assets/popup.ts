import type { Asset, AssetSource } from "../../types/asset";
import { SessionResourceBudget } from "../runtime/budget";
import {
  hostPermissionPattern,
  httpUrl,
  parseResourceBody,
  parseResourceList,
  requestRecordedResource,
} from "../runtime/resource-bridge";
import {
  createOperationScope,
  SessionOperationError,
} from "../runtime/session";
import { classifyAssetMimeType } from "./classify";
import {
  createSvgPipelineFromBytes,
  sniffImageFormat,
  validatedImageBlob,
} from "./content";
import { parseRasterDimensions, type RasterHeaderInfo } from "./dimensions";
import {
  collectDocumentAssets,
  DOM_SCAN_LIMITS,
  MAX_INLINE_TOTAL,
  parseDomImage,
  parseDomSnapshot,
} from "./dom";
import { exportName } from "./export";
import {
  dataImage,
  imageFormat,
  isLocalBlobUrl,
  MAX_LOCAL_TOTAL,
} from "./local";
import {
  assetFilename,
  MAX_ASSET_BYTES,
  MAX_ASSETS,
  sanitizeLeafFilename,
} from "./resource";
import { resolveInlineSvgs } from "./svg/resolver";
import { SVG_VISUAL_PROPERTIES } from "./svg/styles";
import {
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
  inspectSvg: (asset: Asset) => Promise<SvgPipelineResult | null>;
  getTabHost: (
    expectedTabId?: number,
  ) => Promise<{ host: string; supported: boolean }>;
  permissionOrigin: (asset: Asset) => string | null;
  previewSource: (asset: Asset) => string | null;
  canDownloadOriginal: (asset: Asset) => boolean;
  downloadOriginal: (asset: Asset) => Promise<number>;
  budgetSnapshot?: () => ReturnType<SessionResourceBudget["snapshot"]>;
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

// Executed inside the scanned document for user-initiated previews or export.
// Explicit ON enables ordinary CORS reads of observed HTTP image URLs.
async function readObservedResource(
  targetUrl: string,
  maxBytes: number,
  expectedOrigin: string,
  external: boolean,
) {
  try {
    const parsed = new URL(targetUrl);
    const isBlob = parsed.protocol === "blob:";
    if (location.origin !== expectedOrigin) {
      return { failed: true, reason: "document_changed" };
    }
    const allowedOrigin = isBlob
      ? parsed.origin === location.origin
      : ["http:", "https:"].includes(parsed.protocol) &&
        !parsed.username &&
        !parsed.password &&
        (parsed.origin === location.origin || external);
    if (!allowedOrigin) return { failed: true, reason: "origin_not_allowed" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(targetUrl, {
        credentials: "omit",
        mode: "cors",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: isBlob ? "default" : "force-cache",
        signal: controller.signal,
      });
      if (!response.ok) {
        return { failed: true, reason: `http_status_${response.status}` };
      }
      if (!response.body) {
        return { failed: true, reason: "missing_response_body" };
      }
      const mime = response.headers.get("content-type") || "";
      const allowedMime =
        mime === "" ||
        /^image\/(?:png|jpeg|webp|avif|gif|svg\+xml|svg)(?:;|$)/i.test(mime) ||
        /^(?:text\/plain|application\/xml|text\/xml|application\/octet-stream)(?:;|$)/i.test(
          mime,
        );
      if (!allowedMime) {
        return { failed: true, reason: "mime" };
      }
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > maxBytes) return { failed: true, reason: "oversize" };
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      let binary = "";
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += 8192) {
          binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
        }
      }
      return { mime, body: btoa(binary) };
    } catch {
      return {
        failed: true,
        reason: controller.signal.aborted
          ? "request_timeout"
          : "fetch_failed_or_blocked",
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { failed: true, reason: "resource_read_failed" };
  }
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

function decodeBase64Body(
  body: string,
  maxBytes: number,
): Uint8Array<ArrayBuffer> {
  const compact = body.replace(/\s+/g, "");
  if (compact.length > Math.ceil(maxBytes / 3) * 4) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "base64_oversize",
    );
  }
  const binary = atob(compact);
  if (binary.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "empty_response",
    );
  }
  if (binary.length > maxBytes) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "decoded_oversize",
    );
  }
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function createPopupSession(
  onChange: (state: PopupInspectionState) => void,
): PopupSession {
  let activeTabId: number | null = null;
  let activeOrigin: string | null = null;
  let activeDocumentId: string | null = null;
  let nextId = 0;

  const scope = createOperationScope();
  const budget = new SessionResourceBudget();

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
  const observedHttp = new Map<number, { url: string; dom: boolean }>();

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

  function processFetchedResult(data: {
    mime?: unknown;
    body?: unknown;
    reason?: unknown;
  }): { blob: Blob; svg?: SvgPipelineResult } {
    if (data?.reason === "oversize") {
      throw new SvgStageError(
        "oversize",
        "response_availability",
        "size_limit_exceeded",
        "response_oversize",
      );
    }
    if (data?.reason === "mime") {
      throw new SvgStageError(
        "unsupported",
        "mime_classification",
        "invalid_svg",
        "unsupported_mime",
      );
    }
    if (typeof data?.body !== "string") {
      const reason =
        typeof data.reason === "string" &&
        (/^http_status_[1-5]\d{2}$/.test(data.reason) ||
          [
            "document_changed",
            "origin_not_allowed",
            "request_timeout",
            "fetch_failed_or_blocked",
            "resource_read_failed",
          ].includes(data.reason))
          ? data.reason
          : "missing_response_body";
      throw new SvgStageError(
        "unavailable",
        "response_availability",
        "source_unavailable",
        reason,
      );
    }
    const bytes = decodeBase64Body(data.body, MAX_ASSET_BYTES);
    const mimeFmt =
      typeof data.mime === "string" ? imageFormat(data.mime) : null;
    const sniffed = sniffImageFormat(bytes);
    const fmt = mimeFmt ?? sniffed;
    if (!fmt) {
      throw new SvgStageError(
        "unsupported",
        "mime_classification",
        "invalid_svg",
        "unrecognized_image_format",
      );
    }
    if (fmt === "svg") {
      const svg = createSvgPipelineFromBytes(bytes, MAX_ASSET_BYTES);
      return { blob: svg.previewBlob, svg };
    }
    return { blob: validatedImageBlob(bytes, fmt) };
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
      const recordedUrls = new Set<string>();
      if (bridge) {
        try {
          const list = await executeScriptWithTimeout(
            requestRecordedResource({ ...bridge, action: "list" }),
            10000,
            op.signal,
          );
          for (const url of parseResourceList(list)) recordedUrls.add(url);
        } catch {}
        if (!op.isCurrent()) return;
      }
      const observed = new Set(snapshot.urls.map((item) => item.url));
      for (const url of recordedUrls) {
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

      for (const item of snapshot.urls) {
        const itemSources: AssetSource[] = observed.has(item.url)
          ? [...(item.sources ?? [item.source])]
          : [];
        if (recordedUrls.has(item.url)) itemSources.push("network");
        const existingId = urls.get(item.url);
        const existing =
          existingId === undefined ? undefined : assets.get(existingId);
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
        if (assets.size >= MAX_ASSETS) continue;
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
        const permission =
          !sameOrigin && external && observed.has(item.url)
            ? hostPermissionPattern(item.url)
            : null;
        if (permission) permissionOrigins.set(id, permission);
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
              if (body) return processFetchedResult(body);
            }
            // Network-only candidates must not trigger a new request.
            if (!observed.has(targetUrl)) {
              return processFetchedResult({});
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
            const data = res[0]?.result as
              | { mime?: unknown; body?: unknown; reason?: unknown }
              | undefined;
            if (
              permission &&
              data?.reason === "fetch_failed_or_blocked" &&
              typeof chrome.permissions?.contains === "function" &&
              (await chrome.permissions.contains({ origins: [permission] }))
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
              // This call runs in the extension page, not the content world.
              // The host grant is checked for the exact observed URL above.
              const fetched = await executeScriptWithTimeout(
                readObservedResource(
                  targetUrl,
                  MAX_ASSET_BYTES,
                  location.origin,
                  true,
                ),
                10000,
                op.signal,
              );
              if (!op.isCurrent()) throw new Error("unavailable");
              return processFetchedResult(fetched);
            }
            return processFetchedResult(data ?? {});
          });
        }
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
            const svg =
              classification.format === "svg"
                ? createSvgPipelineFromBytes(
                    new Uint8Array(await blob.arrayBuffer()),
                    MAX_ASSET_BYTES,
                  )
                : undefined;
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

  async function readEntry(
    asset: Asset,
  ): Promise<{ blob: Blob; svg?: SvgPipelineResult }> {
    const reader = readers.get(asset.id);
    if (!reader || !activeOrigin) throw new Error("unavailable");
    const op = scope.begin();
    let pending = readCache.get(asset.id);
    if (pending) {
      budget.touch(`popup:${asset.id}`);
    } else {
      const reservation = budget.reserveRead(
        `popup:${asset.id}`,
        asset.size ?? MAX_ASSET_BYTES,
      );
      if (!reservation) {
        throw new SvgStageError(
          "oversize",
          "decoding",
          "size_limit_exceeded",
          "session_budget_exceeded",
        );
      }
      pending = reader()
        .then((result) => {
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
    }
    const result = await pending;
    if (!op.isCurrent()) throw new Error("unavailable");
    const { blob, svg } = result;
    if (svg) svgPipelines.set(asset.id, svg);
    const current = assets.get(asset.id);
    const classification = classifyAssetMimeType(blob.type);
    if (current && classification) {
      let rasterInfo: RasterHeaderInfo | null = null;
      if (
        classification.format !== "svg" &&
        classification.format !== "unknown" &&
        classification.format !== "glb" &&
        classification.format !== "gltf" &&
        classification.format !== "ktx2" &&
        classification.format !== "hdr"
      ) {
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
      const updated: Asset = {
        ...current,
        ...classification,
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

  async function read(asset: Asset): Promise<Blob> {
    const { blob } = await readEntry(asset);
    return blob;
  }

  async function inspectSvg(asset: Asset): Promise<SvgPipelineResult | null> {
    const cached = svgPipelines.get(asset.id);
    if (cached) return cached;
    const { svg } = await readEntry(asset);
    return svg ?? null;
  }

  function previewSource(asset: Asset): string | null {
    const entry = observedHttp.get(asset.id);
    // Network-only records are not replayed automatically for thumbnails.
    return entry?.dom && assets.has(asset.id) ? entry.url : null;
  }

  function canDownloadOriginal(asset: Asset): boolean {
    const current = assets.get(asset.id);
    return Boolean(
      current &&
        observedHttp.has(asset.id) &&
        !["invalid_svg", "export_restricted", "size_limit_exceeded"].includes(
          current.status ?? "",
        ),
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
    // Explicit raw download, not a validated export. Chrome controls cookies,
    // redirects and download safety. Never supply custom headers or open files.
    const filename = sanitizeLeafFilename(url.pathname.split("/").pop() ?? "");
    return chrome.downloads.download({
      url: url.href,
      ...(/\.(?:png|apng|jpe?g|webp|avif|gif|svg)$/i.test(filename)
        ? { filename }
        : {}),
      conflictAction: "uniquify",
      saveAs: true,
    });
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
    inspectSvg,
    getTabHost,
    permissionOrigin: (asset) => permissionOrigins.get(asset.id) ?? null,
    previewSource,
    canDownloadOriginal,
    downloadOriginal,
    budgetSnapshot: () => budget.snapshot(),
  };
}
