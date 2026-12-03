import type { Asset } from "../../types/asset";
import { type AssetTrust, assetTrust, diagnosticTrust } from "./asset-trust";
import { assertExportable, exportName, prepareAssetExport } from "./export";
import { sanitizeLeafFilename } from "./resource";
import {
  type SvgPipelineResult,
  SvgStageError,
  type SvgStatus,
} from "./svg/types";
import {
  createAssetZip,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  type ZipEntry,
} from "./zip";

export interface BatchFailure {
  name: string;
  status?: SvgStatus;
  reason: string;
}

export function batchSelection(
  visible: readonly number[],
  selected: readonly number[],
) {
  const ids = [...new Set(visible)].slice(0, MAX_BATCH_FILES);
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

export function nextBatchSelection(
  visible: readonly number[],
  selected: readonly number[],
  handedOff: ReadonlySet<number>,
  accepted: readonly number[],
  verifiedOnly: boolean,
): number[] {
  const sent = new Set([...handedOff, ...accepted]);
  if (verifiedOnly) return [];
  if (
    selected.length === MAX_BATCH_FILES &&
    selected.every((id) => accepted.includes(id))
  ) {
    return batchSelection(
      visible.filter((id) => !sent.has(id)),
      [],
    ).ids;
  }
  return selected.filter((id) => !accepted.includes(id));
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
  const entries: ZipEntry[] = [];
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
      const data = new Uint8Array(await blob.arrayBuffer());
      if (!active()) return null;
      entries.push({ name: filename, bytes: data });
      bytes += data.length;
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
    zip: entries.length ? createAssetZip(entries) : null,
    count: entries.length,
    failed,
  };
}

export interface ReviewedAsset {
  asset: Asset;
  trust: AssetTrust;
  entry?: ZipEntry;
  native?: boolean;
  failure?: BatchFailure;
}

/** Inspect once, before requesting consent or saving any file. */
export async function reviewBatch(
  selected: Asset[],
  read: (asset: Asset) => Promise<Blob>,
  active: () => boolean,
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>,
  canDownloadOriginal?: (asset: Asset) => boolean,
  prepare = prepareAssetExport,
): Promise<ReviewedAsset[] | null> {
  const reviewed: ReviewedAsset[] = [];
  let bytes = 0;
  for (const asset of selected.slice(0, MAX_BATCH_FILES)) {
    if (!active()) return null;
    try {
      const prepared = await prepare(asset, read, inspectSvg);
      if (!active()) return null;
      let blob = prepared.blob;
      let name = prepared.filename;
      const trust =
        prepared.mode === "sanitized" || assetTrust(asset) === "unsafe"
          ? "unsafe"
          : "verified";
      if (trust === "unsafe" && inspectSvg && asset.format === "svg") {
        const pipeline = await inspectSvg(asset);
        if (!active()) return null;
        if (pipeline?.originalSource) {
          blob = new Blob([pipeline.originalSource], { type: "text/plain" });
          name = `${sanitizeLeafFilename(asset.name).slice(0, 85)}.txt`;
        }
      }
      if (bytes + blob.size > MAX_BATCH_BYTES) {
        reviewed.push({
          asset,
          trust: "unverified",
          failure: {
            name: asset.name,
            status: "size_limit_exceeded",
            reason: "batch_bytes_exceeded",
          },
        });
        continue;
      }
      const data = new Uint8Array(await blob.arrayBuffer());
      if (!active()) return null;
      bytes += data.length;
      reviewed.push({ asset, trust, entry: { name, bytes: data } });
    } catch (error) {
      if (!active()) return null;
      const diagnostic =
        error instanceof SvgStageError ? error.diagnostic : undefined;
      const trust =
        diagnosticTrust(diagnostic) === "unsafe" ||
        assetTrust(asset) === "unsafe"
          ? "unsafe"
          : "unverified";
      reviewed.push({
        asset,
        trust,
        ...(trust === "unverified" && canDownloadOriginal?.(asset)
          ? { native: true }
          : {
              failure: {
                name: asset.name,
                ...(diagnostic ? { status: diagnostic.status } : {}),
                reason: diagnostic?.reason ?? "export_failed",
              },
            }),
      });
    }
  }
  return active() ? reviewed : null;
}

export function reviewedZip(
  reviewed: readonly ReviewedAsset[],
  verifiedOnly: boolean,
): Blob | null {
  const entries = reviewed.flatMap((item) =>
    item.entry && (!verifiedOnly || item.trust === "verified")
      ? [item.entry]
      : [],
  );
  return entries.length ? createAssetZip(entries) : null;
}
