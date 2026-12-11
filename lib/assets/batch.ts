import type { Asset } from "../../types/asset";
import type { ArchiveEntry } from "../workers/protocol";
import { buildZipPart } from "./archive-export";
import { type AssetTrust, assetTrust, diagnosticTrust } from "./asset-trust";
import { assertExportable, exportName, prepareAssetExport } from "./export";
import { modelFormat } from "./model-container";
import { isDownloadBlockedByPolicy } from "./native-download";
import { sanitizeLeafFilename } from "./resource";
import {
  type SvgPipelineResult,
  SvgStageError,
  type SvgStatus,
} from "./svg/types";
import {
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  MAX_FILE_ARCHIVE_BYTES,
} from "./zip";

export interface BatchFailure {
  name: string;
  status?: SvgStatus;
  reason: string;
}

/** Safe displays/selects only assets with an existing verified trust verdict. */
export function assetAllowedInMode(asset: Asset, safeMode: boolean): boolean {
  return !safeMode || assetTrust(asset) === "verified";
}

/** Drop removed and no-longer-verified IDs rather than restoring them on mode changes. */
export function pruneAssetSelection(
  assets: readonly Asset[],
  ids: number[],
  safeMode: boolean,
): number[] {
  const allowed = new Set(
    assets
      .filter((asset) => assetAllowedInMode(asset, safeMode))
      .map((asset) => asset.id),
  );
  const next = ids.filter((id) => allowed.has(id));
  return next.length === ids.length ? ids : next;
}

export function batchSelection(
  visible: readonly number[],
  selected: readonly number[],
) {
  const ids = [...new Set(visible)];
  const all = ids.length > 0 && ids.every((id) => selected.includes(id));
  return { ids, all, partial: selected.length > 0 && !all };
}

/** Keep unsent assets first, preserving discovery order within both groups. */
export function orderBatchAssets<T extends { id: number }>(
  assets: readonly T[],
  handedOff: ReadonlySet<number>,
): T[] {
  return [
    ...assets.filter((asset) => !handedOff.has(asset.id)),
    ...assets.filter((asset) => handedOff.has(asset.id)),
  ];
}

export async function buildBatchZip(
  selected: Asset[],
  read: (asset: Asset) => Promise<Blob>,
  active: () => boolean,
  validate: (blob: Blob) => Promise<void> = assertExportable,
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>,
  onFailure?: (failure: BatchFailure) => void,
): Promise<{
  zip: Blob | null;
  count: number;
  failed: number;
} | null> {
  const entries: ArchiveEntry[] = [];
  let bytes = 0;
  let failed = Math.max(0, selected.length - MAX_BATCH_FILES);
  for (const extra of selected.slice(MAX_BATCH_FILES)) {
    onFailure?.({
      name: extra.name,
      status: "size_limit_exceeded",
      reason: "batch_limit_exceeded",
    });
  }
  for (const asset of selected.slice(0, MAX_BATCH_FILES)) {
    if (!active()) return null;
    try {
      let blob: Blob;
      let filename: string;
      if (
        inspectSvg ||
        (validate === assertExportable && asset.format === "svg")
      ) {
        const prepared = await prepareAssetExport(asset, read, inspectSvg);
        blob = prepared.blob;
        filename = prepared.filename;
      } else {
        blob = await read(asset);
        if (!active()) return null;
        if (bytes + blob.size > MAX_BATCH_BYTES) {
          failed += 1;
          onFailure?.({
            name: asset.name,
            status: "size_limit_exceeded",
            reason: "batch_bytes_exceeded",
          });
          continue;
        }
        await validate(blob);
        filename = exportName(asset, blob);
      }
      if (!active()) return null;
      if (bytes + blob.size > MAX_BATCH_BYTES) {
        failed += 1;
        onFailure?.({
          name: asset.name,
          status: "size_limit_exceeded",
          reason: "batch_bytes_exceeded",
        });
        continue;
      }
      entries.push({ name: filename, blob });
      bytes += blob.size;
    } catch (error) {
      failed += 1;
      const diagnostic =
        error instanceof SvgStageError ? error.diagnostic : null;
      onFailure?.({
        name: asset.name,
        ...(diagnostic ? { status: diagnostic.status } : {}),
        reason:
          diagnostic?.reason ??
          (error instanceof Error && /^[a-z0-9_]{1,48}$/.test(error.message)
            ? error.message
            : "export_failed"),
      });
    }
  }
  if (!active()) return null;
  return {
    zip: entries.length ? await buildZipPart(entries) : null,
    count: entries.length,
    failed,
  };
}

export interface ReviewedAsset {
  asset: Asset;
  trust: AssetTrust;
  entry?: ArchiveEntry;
  native?: boolean;
  failure?: BatchFailure;
}

type ReadAsset = (asset: Asset) => Promise<Blob>;
type InspectSvg = (asset: Asset) => Promise<SvgPipelineResult | null>;
type CanDownloadOriginal = (asset: Asset) => boolean;
type Progress = (done: number, total: number) => void;

async function reviewAsset(
  asset: Asset,
  read: ReadAsset,
  active: () => boolean,
  inspectSvg?: InspectSvg,
  canDownloadOriginal?: CanDownloadOriginal,
  prepare = prepareAssetExport,
  archiveLimit = MAX_BATCH_BYTES,
): Promise<ReviewedAsset | null> {
  if (!active()) return null;
  try {
    const prepared = await prepare(asset, read, inspectSvg);
    if (!active()) return null;
    let blob = prepared.blob;
    let name = prepared.filename;
    // Model inspection validates structure, not every geometry/texture payload.
    const trust =
      prepared.mode === "sanitized" || assetTrust(asset) === "unsafe"
        ? "unsafe"
        : modelFormat(blob.type)
          ? "unverified"
          : "verified";
    if (trust === "unsafe" && inspectSvg && asset.format === "svg") {
      const pipeline = await inspectSvg(asset);
      if (!active()) return null;
      if (pipeline?.originalSource) {
        blob = new Blob([pipeline.originalSource], { type: "text/plain" });
        name = `${sanitizeLeafFilename(asset.name).slice(0, 85)}.txt`;
      }
    }
    if (blob.size > archiveLimit) {
      return {
        asset,
        trust: "unverified",
        failure: {
          name: asset.name,
          status: "size_limit_exceeded",
          reason: "batch_bytes_exceeded",
        },
      };
    }
    return active() ? { asset, trust, entry: { name, blob } } : null;
  } catch (error) {
    if (!active()) return null;
    const diagnostic =
      error instanceof SvgStageError ? error.diagnostic : undefined;
    const trust =
      diagnosticTrust(diagnostic) === "unsafe" || assetTrust(asset) === "unsafe"
        ? "unsafe"
        : "unverified";
    return {
      asset,
      trust,
      ...(trust === "unverified" &&
      !isDownloadBlockedByPolicy(asset) &&
      (!diagnostic || !isDownloadBlockedByPolicy({ ...asset, diagnostic })) &&
      canDownloadOriginal?.(asset)
        ? { native: true }
        : {
            failure: {
              name: asset.name,
              ...(diagnostic ? { status: diagnostic.status } : {}),
              reason: diagnostic?.reason ?? "export_failed",
            },
          }),
    };
  }
}

/** Inspect the entire selection, retaining metadata only until consent. */
export async function reviewBatch(
  selected: Asset[],
  read: ReadAsset,
  active: () => boolean,
  inspectSvg?: InspectSvg,
  canDownloadOriginal?: CanDownloadOriginal,
  prepare = prepareAssetExport,
  progress?: Progress,
  archiveLimit = MAX_BATCH_BYTES,
): Promise<ReviewedAsset[] | null> {
  const reviewed: ReviewedAsset[] = [];
  for (const asset of selected) {
    const item = await reviewAsset(
      asset,
      read,
      active,
      inspectSvg,
      canDownloadOriginal,
      prepare,
      archiveLimit,
    );
    if (!item || !active()) return null;
    const { entry: _entry, ...summary } = item;
    reviewed.push(summary);
    progress?.(reviewed.length, selected.length);
  }
  return active() ? reviewed : null;
}

export interface BatchExportOptions {
  reviewed: readonly ReviewedAsset[];
  verifiedOnly: boolean;
  safeMode?: boolean;
  read: ReadAsset;
  active: () => boolean;
  inspectSvg?: InspectSvg | undefined;
  canDownloadOriginal?: CanDownloadOriginal | undefined;
  downloadOriginal?: ((asset: Asset) => Promise<number>) | undefined;
  savePart: (zip: Blob, part: number, ids: number[]) => Promise<void>;
  saveStream?:
    | ((entries: AsyncIterable<ArchiveEntry>) => Promise<void>)
    | undefined;
  signal?: AbortSignal | undefined;
  onAccepted: (ids: number[]) => void;
  progress?: Progress;
  onStage?: (
    stage: "validating" | "compressing" | "finalizing" | "saving",
  ) => void;
  onArchiveBytes?: (completedBytes: number, totalBytes: number) => void;
  prepare?: typeof prepareAssetExport;
}

/** Revalidate each export, pack one bounded ZIP at a time, and never escalate
 * trust after consent. Cached bytes can be reused by the session reader. */
export async function exportReviewedBatch({
  reviewed,
  verifiedOnly,
  safeMode = false,
  read,
  active,
  inspectSvg,
  canDownloadOriginal,
  downloadOriginal,
  savePart,
  saveStream,
  signal,
  onAccepted,
  progress,
  onStage,
  onArchiveBytes,
  prepare = prepareAssetExport,
}: BatchExportOptions) {
  const chosen = reviewed.filter(
    (item) =>
      (!(verifiedOnly || safeMode) || item.trust === "verified"),
  );
  const accepted: number[] = [];
  const failures: BatchFailure[] = [];
  let entries: ArchiveEntry[] = [];
  let pending: Asset[] = [];
  let bytes = 0;
  let parts = 0;
  let requested = 0;

  // A file-backed single archive consumes each freshly validated input once.
  if (
    saveStream &&
    chosen.every((item) => item.trust === "verified" && !item.native)
  ) {
    let total = 0;
    async function* source() {
      for (const [index, item] of chosen.entries()) {
        if (!active()) throw new Error("cancelled");
        const actual = await reviewAsset(
          item.asset,
          read,
          active,
          inspectSvg,
          canDownloadOriginal,
          prepare,
          MAX_FILE_ARCHIVE_BYTES,
        );
        if (!actual || !active()) throw new Error("cancelled");
        if (
          !item.failure &&
          actual.entry &&
          actual.trust === "verified" &&
          pending.length < MAX_BATCH_FILES &&
          actual.entry.blob.size <= MAX_FILE_ARCHIVE_BYTES - total
        ) {
          total += actual.entry.blob.size;
          pending.push(item.asset);
          yield actual.entry;
        } else {
          failures.push(
            item.failure ??
              actual.failure ?? {
                name: item.asset.name,
                reason: "archive_limit_or_verification_changed",
              },
          );
        }
        progress?.(index + 1, chosen.length);
      }
    }
    try {
      await saveStream(source());
      if (!active()) return null;
      const ids = pending.map((asset) => asset.id);
      onAccepted(ids);
      return { accepted: ids, failures, parts: 1, requested };
    } catch {
      if (!active()) return null;
      failures.push(
        ...pending.map((asset) => ({
          name: asset.name,
          reason: "download_failed",
        })),
      );
      if (!failures.length) throw new Error("archive output unavailable");
      return { accepted, failures, parts, requested };
    }
  }

  async function flush() {
    if (!entries.length || !active()) return;
    const ids = pending.map((asset) => asset.id);
    try {
      {
        onStage?.("compressing");
        const zip = await buildZipPart(entries, signal, onArchiveBytes);
        if (!active()) return;
        onStage?.("saving");
        await savePart(zip, parts + 1, ids);
      }
      parts += 1;
      if (active()) {
        accepted.push(...ids);
        onAccepted(ids);
      }
    } catch {
      for (const asset of pending) {
        failures.push({ name: asset.name, reason: "download_failed" });
      }
    } finally {
      entries = [];
      pending = [];
      bytes = 0;
    }
  }

  for (const [index, item] of chosen.entries()) {
    if (!active()) return null;
    if (item.failure) {
      failures.push(item.failure);
    } else if (item.native) {
      try {
        if (
          verifiedOnly ||
          safeMode ||
          !canDownloadOriginal?.(item.asset) ||
          !downloadOriginal
        ) {
          throw new Error("unavailable");
        }
        await downloadOriginal(item.asset);
        if (!active()) return null;
        accepted.push(item.asset.id);
        onAccepted([item.asset.id]);
        requested += 1;
      } catch {
        failures.push({ name: item.asset.name, reason: "download_failed" });
      }
    } else {
      const actual = await reviewAsset(
        item.asset,
        read,
        active,
        inspectSvg,
        canDownloadOriginal,
        prepare,
      );
      if (!actual || !active()) return null;
      if (!actual.entry || actual.trust !== item.trust) {
        failures.push(
          actual.failure ?? {
            name: item.asset.name,
            reason: "verification_changed",
          },
        );
      } else {
        if (
          entries.length >= MAX_BATCH_FILES ||
          bytes + actual.entry.blob.size > MAX_BATCH_BYTES
        ) {
          await flush();
          if (!active()) return null;
        }
        entries.push(actual.entry);
        pending.push(item.asset);
        bytes += actual.entry.blob.size;
      }
    }
    progress?.(index + 1, chosen.length);
  }
  await flush();
  return active() ? { accepted, failures, parts, requested } : null;
}
