import type { Asset } from "../../types/asset";
import { assertExportable, exportName, prepareAssetExport } from "./export";
import type { SvgPipelineResult } from "./svg/types";
import {
  createAssetZip,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  type ZipEntry,
} from "./zip";

export function batchSelection(
  visible: readonly number[],
  selected: readonly number[],
) {
  const ids = [...new Set(visible)].slice(0, MAX_BATCH_FILES);
  const all = ids.length > 0 && ids.every((id) => selected.includes(id));
  return { ids, all, partial: selected.length > 0 && !all };
}

export async function buildBatchZip(
  selected: Asset[],
  read: (asset: Asset) => Promise<Blob>,
  active: () => boolean,
  validate: (blob: Blob) => Promise<void> = assertExportable,
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>,
): Promise<{ zip: Blob | null; count: number; failed: number } | null> {
  const entries: ZipEntry[] = [];
  let bytes = 0;
  let failed = Math.max(0, selected.length - MAX_BATCH_FILES);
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
          continue;
        }
        await validate(blob);
        filename = exportName(asset, blob);
      }
      if (!active()) return null;
      if (bytes + blob.size > MAX_BATCH_BYTES) {
        failed += 1;
        continue;
      }
      const data = new Uint8Array(await blob.arrayBuffer());
      if (!active()) return null;
      entries.push({ name: filename, bytes: data });
      bytes += data.length;
    } catch {
      failed += 1;
    }
  }
  if (!active()) return null;
  return {
    zip: entries.length ? createAssetZip(entries) : null,
    count: entries.length,
    failed,
  };
}
