import type { Asset } from "../../types/asset";
import { SessionOperationError } from "../runtime/session";
import { markTaskPriority, taskPriority } from "../runtime/task-priority";
import type { StreamRasterFormat, StreamRasterResult } from "../wasm/raster";
import { assetWorker } from "../workers/client";
import { assetTrust, needsPreviewVerification } from "./asset-trust";
import { isMediaCategory } from "./media";
import { canPreviewNative } from "./native-download";
import {
  completeBufferLimitForFormat,
  selectAcquisitionStrategy,
} from "./processing-policy";
import { canReadAsset } from "./resource";
import { SvgStageError } from "./svg/types";

export function streamRasterFormat(
  format: Asset["format"],
): StreamRasterFormat | null {
  return format === "png" ||
    format === "jpeg" ||
    format === "webp" ||
    format === "gif" ||
    format === "avif"
    ? format
    : null;
}

export function isKnownLargeRaster(asset: Asset): boolean {
  const size = asset.size ?? asset.observedSize ?? 0;
  return (
    streamRasterFormat(asset.format) !== null &&
    size > completeBufferLimitForFormat(asset.format)
  );
}

export function isRasterBufferLimitError(
  asset: Asset,
  error: unknown,
): boolean {
  return (
    streamRasterFormat(asset.format) !== null &&
    error instanceof SvgStageError &&
    error.diagnostic.status === "size_limit_exceeded"
  );
}

export async function validateLargeRasterUrl(
  url: string,
  format: StreamRasterFormat,
  signal: AbortSignal,
): Promise<StreamRasterResult | null> {
  const controller = new AbortController();
  const lifetime = markTaskPriority(
    AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120_000)]),
    taskPriority(signal),
  );
  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: lifetime,
    });
    if (
      response.status !== 200 ||
      response.headers.has("content-range") ||
      !response.body
    )
      return null;
    const encoding = response.headers.get("content-encoding");
    const headerLen = Number(response.headers.get("content-length") ?? "");
    const size =
      (!encoding || encoding.toLowerCase() === "identity") &&
      Number.isSafeInteger(headerLen) &&
      headerLen > 0
        ? headerLen
        : null;
    return await assetWorker.run(
      { operation: "raster.stream", stream: response.body, format, size },
      lifetime,
    );
  } finally {
    // Also abort the response when the Worker rejects admission or times out.
    controller.abort();
  }
}

export function applyLargeRasterResult(
  asset: Asset,
  result: StreamRasterResult,
): Asset {
  const dimensions =
    result.width > 0 && result.height > 0
      ? { width: result.width, height: result.height }
      : asset.dimensions;
  const animated = result.frames > 1;
  const size = result.bytes > 0 ? result.bytes : asset.size;

  if (result.status === "valid") {
    const { diagnostic: _drop, declaredImage: _declared, ...rest } = asset;
    return {
      ...rest,
      status: "ready",
      // The checked response is not retained. A later native preview or
      // download can receive different bytes from the same URL.
      formatConfidence: "inferred",
      validationStage: "container_validated",
      originalDownloadState: "unverified_allowed",
      ...(size !== null ? { size } : {}),
      ...(dimensions ? { dimensions } : {}),
      ...(animated
        ? { category: "animation", animationFrames: result.frames }
        : {}),
    };
  }

  if (result.status === "limit") {
    return {
      ...asset,
      status: "size_limit_exceeded",
      ...(size !== null ? { size } : {}),
      ...(dimensions ? { dimensions } : {}),
      diagnostic: {
        stage: "network_acquisition",
        status: "size_limit_exceeded",
        reason: "size_limit",
      },
    };
  }

  if (result.status === "invalid") {
    return {
      ...asset,
      status: "rendering_failed",
      formatConfidence: "inferred",
      ...(size !== null ? { size } : {}),
      diagnostic: {
        stage: "security_validation",
        status: "rendering_failed",
        reason: "signature_mismatch",
      },
    };
  }

  return {
    ...asset,
    status: "source_unavailable",
    diagnostic: {
      stage: "network_acquisition",
      status: "source_unavailable",
      reason:
        result.status === "incomplete"
          ? "incomplete_response"
          : "stream_unavailable",
    },
    ...(size !== null ? { size } : {}),
    ...(dimensions ? { dimensions } : {}),
  };
}

export async function runLargeRasterVerification(
  asset: Asset,
  url: string | undefined,
  signal: AbortSignal,
): Promise<Asset | null> {
  if (!url) return null;
  const fmt = streamRasterFormat(asset.format);
  if (!fmt) return null;
  const result = await validateLargeRasterUrl(url, fmt, signal);
  if (!result)
    return {
      ...asset,
      status: "source_unavailable",
      diagnostic: {
        stage: "network_acquisition",
        status: "source_unavailable",
        reason: "stream_unavailable",
      },
    };
  return applyLargeRasterResult(asset, result);
}

export function isTransientVerificationError(error: unknown): boolean {
  if (error instanceof SessionOperationError) {
    return error.reason === "timeout";
  }
  if (error instanceof SvgStageError) {
    return (
      error.diagnostic.reason === "request_timeout" ||
      error.diagnostic.reason === "session_budget_exceeded"
    );
  }
  return false;
}

export async function verifyObservedAssetPreview(params: {
  asset: Asset | undefined;
  scanned: boolean;
  activeOrigin: string | null;
  observed: { url: string; dom?: boolean } | undefined;
  attempts: Set<number>;
  beginVerification?: () => () => void;
  signal: AbortSignal;
  isCurrent: () => boolean;
  verifyDocumentScope?: (() => Promise<void>) | undefined;
  readComplete: (asset: Asset) => Promise<unknown>;
  getLatestAsset?: (id: number) => Asset | undefined;
  applyUpdate: (updated: Asset, expectedRevision: number | undefined) => void;
  onTransientError?: () => void;
}): Promise<Asset | undefined> {
  const { asset, scanned, activeOrigin, observed, attempts, signal } = params;
  if (
    !scanned ||
    !activeOrigin ||
    !asset ||
    !observed?.dom ||
    !canReadAsset(asset) ||
    !canPreviewNative(asset) ||
    isMediaCategory(asset.category) ||
    (!needsPreviewVerification(asset) &&
      !(
        !asset.declaredImage &&
        asset.status === "size_limit_exceeded" &&
        streamRasterFormat(asset.format) !== null
      )) ||
    attempts.has(asset.id)
  ) {
    return params.isCurrent() && !signal.aborted ? asset : undefined;
  }
  const knownBytes = asset.size ?? asset.observedSize ?? null;
  const isKnownLargeStream =
    knownBytes !== null &&
    knownBytes > completeBufferLimitForFormat(asset.format) &&
    selectAcquisitionStrategy(asset) === "stream" &&
    streamRasterFormat(asset.format) !== null;

  const finishVerification = params.beginVerification?.();
  let streamStarted = false;
  let acquisitionStarted = false;
  try {
    if (isKnownLargeStream) {
      await params.verifyDocumentScope?.();
      if (!params.isCurrent() || signal.aborted) return;
      attempts.add(asset.id);
      acquisitionStarted = true;
      streamStarted = true;
      const updated = await runLargeRasterVerification(
        asset,
        observed.url,
        signal,
      );
      if (!updated || !params.isCurrent() || signal.aborted) return;
      await params.verifyDocumentScope?.();
      if (!params.isCurrent() || signal.aborted) return;
      params.applyUpdate(updated, asset.revision);
      return params.getLatestAsset?.(asset.id);
    }

    attempts.add(asset.id);
    acquisitionStarted = true;
    await params.readComplete(asset);
  } catch (error) {
    // Do not permanently blacklist an asset on abort or transient timeout/budget contention.
    if (!params.isCurrent() || signal.aborted) {
      if (acquisitionStarted) attempts.delete(asset.id);
      return;
    }
    if (isTransientVerificationError(error)) {
      attempts.delete(asset.id);
      params.onTransientError?.();
      return params.getLatestAsset?.(asset.id);
    }
    // If an unknown-size streamable raster hit the 5 MiB complete-buffer limit,
    // fall back to bounded Rust/WASM streaming validation instead of leaving it unverified.
    const latest = params.getLatestAsset?.(asset.id);
    if (
      streamStarted &&
      latest &&
      latest.status === undefined &&
      assetTrust(latest) === "unverified"
    ) {
      params.applyUpdate(
        {
          ...latest,
          status: "source_unavailable",
          diagnostic: {
            stage: "network_acquisition",
            status: "source_unavailable",
            reason: "stream_unavailable",
          },
        },
        asset.revision,
      );
    }
    if (
      latest &&
      !latest.declaredImage &&
      latest.status === "size_limit_exceeded" &&
      streamRasterFormat(latest.format) !== null
    ) {
      try {
        await params.verifyDocumentScope?.();
        if (!params.isCurrent() || signal.aborted) return;
        const updated = await runLargeRasterVerification(
          latest,
          observed.url,
          signal,
        );
        if (!updated || !params.isCurrent() || signal.aborted) return;
        await params.verifyDocumentScope?.();
        if (!params.isCurrent() || signal.aborted) return;
        params.applyUpdate(updated, latest.revision);
      } catch {
        // Keep the existing size_limit_exceeded diagnostic and eligible original download.
      }
    }
  } finally {
    finishVerification?.();
  }
  return params.isCurrent() && !signal.aborted
    ? params.getLatestAsset?.(asset.id)
    : undefined;
}
