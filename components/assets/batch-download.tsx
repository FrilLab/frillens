import { useEffect, useRef, useState } from "react";
import {
  assertExportable,
  exportName,
  saveBlobUrl,
} from "../../lib/assets/export";
import {
  createAssetZip,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  type ZipEntry,
} from "../../lib/assets/zip";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";

interface Props {
  selected: Asset[];
  visible: Asset[];
  onSelect: (ids: number[]) => void;
  read: (asset: Asset) => Promise<Blob>;
  compact?: boolean;
}

const msg = (key: string, values?: string[]) =>
  chrome.i18n.getMessage(key, values);

export function BatchDownload({
  selected,
  visible,
  onSelect,
  read,
  compact = false,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [ready, setReady] = useState<string | null>(null);
  const url = useRef<string | null>(null);
  const revision = useRef(0);
  const selectionKey = selected.map((asset) => asset.id).join(",");
  const visibleSelectedCount = selected.filter((asset) =>
    visible.some((item) => item.id === asset.id),
  ).length;
  const hiddenCount = Math.max(0, selected.length - visibleSelectedCount);

  function clear() {
    revision.current += 1;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset prepared ZIP whenever selected IDs change without unmounting focus.
  useEffect(() => {
    revision.current += 1;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
    setBusy(false);
    setReady(null);
    setStatus("");
  }, [selectionKey]);

  useEffect(() => {
    return () => {
      revision.current += 1;
      if (url.current) URL.revokeObjectURL(url.current);
      url.current = null;
    };
  }, []);

  function cancel() {
    clear();
    setBusy(false);
    setReady(null);
    setStatus("");
  }

  async function prepare() {
    cancel();
    const current = revision.current;
    const entries: ZipEntry[] = [];
    let bytes = 0;
    let failed = 0;
    setBusy(true);
    for (const asset of selected.slice(0, MAX_BATCH_FILES)) {
      if (current !== revision.current) return;
      try {
        const blob = await read(asset);
        if (current !== revision.current) return;
        if (bytes + blob.size > MAX_BATCH_BYTES) {
          failed += 1;
          continue;
        }
        await assertExportable(blob);
        if (current !== revision.current) return;
        const data = new Uint8Array(await blob.arrayBuffer());
        if (current !== revision.current) return;
        entries.push({ name: exportName(asset, blob), bytes: data });
        bytes += data.length;
      } catch {
        failed += 1;
      }
    }
    if (current !== revision.current) return;
    setBusy(false);
    setStatus(msg("batchResult", [String(entries.length), String(failed)]));
    if (entries.length) {
      const nextUrl = URL.createObjectURL(createAssetZip(entries));
      url.current = nextUrl;
      setReady(nextUrl);
    }
  }

  return (
    <div className="space-y-1 border-b border-border pb-2">
      <div className="flex flex-wrap items-center gap-1">
        <span className="mr-auto text-xs text-muted">
          {msg("batchSelected", [String(selected.length)])}
          {hiddenCount > 0
            ? ` (${msg("batchHidden", [String(hiddenCount)])})`
            : ""}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            cancel();
            onSelect(
              [
                ...new Set([
                  ...selected.map((asset) => asset.id),
                  ...visible.map((asset) => asset.id),
                ]),
              ].slice(0, MAX_BATCH_FILES),
            );
          }}
        >
          {msg("selectVisible")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            cancel();
            onSelect([]);
          }}
        >
          {msg("clearSelection")}
        </Button>
        {busy ? (
          <Button type="button" size="sm" variant="outline" onClick={cancel}>
            {msg("cancelBatch")}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={selected.length === 0}
            onClick={() => void prepare()}
          >
            {msg("prepareZip")}
          </Button>
        )}
        {ready && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => saveBlobUrl(ready, "frillens-assets.zip")}
          >
            {msg("saveZip")}
          </Button>
        )}
      </div>
      {(!compact || busy || status) && (
        <p role="status" className="text-xs text-muted">
          {busy ? msg("batchPreparing") : status || msg("batchLimit")}
        </p>
      )}
    </div>
  );
}
