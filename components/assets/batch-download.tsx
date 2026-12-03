import { Download, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type BatchFailure,
  batchSelection,
  nextBatchSelection,
  type ReviewedAsset,
  reviewBatch,
  reviewedZip,
} from "../../lib/assets/batch";
import { saveBlobUrl } from "../../lib/assets/export";
import { selectedAssetBytes } from "../../lib/assets/metadata";
import {
  PREVIEW_BACKGROUNDS,
  type PreviewBackground,
} from "../../lib/assets/preview-background";
import type { SvgPipelineResult } from "../../lib/assets/svg/types";
import { MAX_BATCH_FILES } from "../../lib/assets/zip";
import { ObjectUrlRegistry } from "../../lib/runtime/object-url";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";
import { statusMessageKey } from "./asset-thumbnail";
import { DownloadWarning } from "./download-warning";

interface Props {
  selected: Asset[];
  visible: Asset[];
  onSelect: (ids: number[]) => void;
  handedOff: ReadonlySet<number>;
  onHandedOff: (ids: number[]) => void;
  read: (asset: Asset) => Promise<Blob>;
  inspectSvg?: (asset: Asset) => Promise<SvgPipelineResult | null>;
  compact?: boolean;
  canDownloadOriginal?: (asset: Asset) => boolean;
  downloadOriginal?: (asset: Asset) => Promise<number>;
  previewBackground: PreviewBackground;
  onPreviewBackgroundChange: (color: PreviewBackground) => void;
}

const msg = (key: string, values?: string[]) =>
  chrome.i18n.getMessage(key, values);

export function BatchDownload({
  selected,
  visible,
  onSelect,
  handedOff,
  onHandedOff,
  read,
  inspectSvg,
  compact = false,
  canDownloadOriginal,
  downloadOriginal,
  previewBackground,
  onPreviewBackgroundChange,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<ReviewedAsset[] | null>(null);
  const [status, setStatus] = useState("");
  const [failures, setFailures] = useState<BatchFailure[]>([]);
  const revision = useRef(0);
  const urlsRef = useRef(new ObjectUrlRegistry());
  const selectionKey = selected
    .map((asset) => asset.id)
    .sort((a, b) => a - b)
    .join(",");
  const internalSelection = useRef<string | null>(null);
  const checkbox = useRef<HTMLInputElement | null>(null);
  const { ids, all, partial } = batchSelection(
    visible
      .filter((asset) => !handedOff.has(asset.id))
      .map((asset) => asset.id),
    selected.map((asset) => asset.id),
  );
  const hiddenCount = selected.filter(
    (asset) => !visible.some((item) => item.id === asset.id),
  ).length;

  const capacity = Math.min(
    MAX_BATCH_FILES,
    Math.max(visible.length, selected.length),
  );
  const selectionLabel = msg("batchSelected", [
    `${selected.length}/${capacity}`,
  ]);

  const skipped = new Map<string, { failure: BatchFailure; count: number }>();
  for (const failure of failures) {
    const key = JSON.stringify([failure.name, failure.reason]);
    const previous = skipped.get(key);
    skipped.set(key, { failure, count: (previous?.count ?? 0) + 1 });
  }

  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = partial;
  }, [partial]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: cancel pending work when selected IDs change.
  useEffect(() => {
    if (internalSelection.current === selectionKey) {
      internalSelection.current = null;
      return;
    }
    internalSelection.current = null;
    revision.current += 1;
    setReview(null);
    setBusy(false);
    setStatus("");
    setFailures([]);
  }, [selectionKey]);

  useEffect(() => {
    const urls = urlsRef.current;
    return () => {
      revision.current += 1;
      urls.dispose();
    };
  }, []);

  function cancel() {
    revision.current += 1;
    setReview(null);
    setBusy(false);
    setStatus("");
    setFailures([]);
  }

  async function saveReview(
    items: ReviewedAsset[],
    verifiedOnly: boolean,
    current: number,
  ) {
    setReview(null);
    setBusy(true);
    try {
      const chosen = verifiedOnly
        ? items.filter((item) => item.trust === "verified")
        : items;
      const zip = reviewedZip(chosen, verifiedOnly);
      const accepted: number[] = [];
      if (current !== revision.current) return;
      if (zip) {
        const url = urlsRef.current.create(zip);
        try {
          saveBlobUrl(url, "frillens-assets.zip");
          const ids = chosen
            .filter((item) => item.entry)
            .map((item) => item.asset.id);
          accepted.push(...ids);
          onHandedOff(ids);
        } finally {
          urlsRef.current.scheduleRevoke(url, 30000);
        }
      }
      const failedFiles = chosen.flatMap((item) =>
        item.failure ? [item.failure] : [],
      );
      let requested = 0;
      for (const item of chosen) {
        if (current !== revision.current) return;
        if (!item.native) continue;
        try {
          if (!downloadOriginal) throw new Error("unavailable");
          await downloadOriginal(item.asset);
          if (current !== revision.current) return;
          accepted.push(item.asset.id);
          onHandedOff([item.asset.id]);
          requested += 1;
        } catch {
          failedFiles.push({
            name: item.asset.name,
            reason: "download_failed",
          });
        }
      }
      if (current !== revision.current) return;
      setFailures(failedFiles);
      if (failedFiles.length || requested || !zip) {
        setStatus(
          msg("batchReviewResult", [
            String(chosen.filter((item) => item.entry).length),
            String(requested),
            String(failedFiles.length),
          ]),
        );
      }
      if (accepted.length || verifiedOnly) {
        const next = nextBatchSelection(
          visible.map((asset) => asset.id),
          selected.map((asset) => asset.id),
          handedOff,
          accepted,
          verifiedOnly,
        );
        const nextKey = [...next].sort((a, b) => a - b).join(",");
        if (nextKey !== selectionKey) {
          internalSelection.current = nextKey;
          onSelect(next);
        }
        if (!failedFiles.length && !requested && next.length) {
          setStatus(msg("batchNextSelected", [String(next.length)]));
        }
      }
    } catch {
      if (current === revision.current) setStatus(msg("batchDownloadFailed"));
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }

  async function download() {
    if (busy || review || !selected.length) return;
    const current = ++revision.current;
    setBusy(true);
    setStatus("");
    setFailures([]);
    try {
      const items = await reviewBatch(
        selected,
        read,
        () => current === revision.current,
        inspectSvg,
        canDownloadOriginal,
      );
      if (!items || current !== revision.current) return;
      if (items.some((item) => item.trust !== "verified")) {
        setReview(items);
      } else {
        await saveReview(items, false, current);
      }
    } catch {
      if (current === revision.current) setStatus(msg("batchDownloadFailed"));
    } finally {
      if (current === revision.current) setBusy(false);
    }
  }

  return (
    <div className="space-y-1 border-b border-border pb-2">
      {review && (
        <DownloadWarning
          items={review}
          onCancel={cancel}
          onConfirm={(only) => void saveReview(review, only, revision.current)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <label
          className="mr-auto flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted"
          title={msg("batchLimit")}
        >
          <input
            ref={checkbox}
            type="checkbox"
            className="accent-[#1186ce]"
            aria-label={msg("selectVisible")}
            checked={all}
            disabled={ids.length === 0 && selected.length === 0}
            onChange={(event) => {
              cancel();
              onSelect(event.target.checked ? ids : []);
            }}
          />
          {selectionLabel}
          {selected.length > 0 && ` · ${selectedAssetBytes(selected)}`}
          {hiddenCount > 0
            ? ` (${msg("batchHidden", [String(hiddenCount)])})`
            : ""}
        </label>
        {busy && (
          <Button type="button" size="sm" variant="ghost" onClick={cancel}>
            {msg("cancelBatch")}
          </Button>
        )}
        <fieldset
          aria-label={msg("previewBackground")}
          className="flex min-w-0 shrink-0 items-center gap-1"
        >
          {PREVIEW_BACKGROUNDS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-label={msg(label)}
              aria-pressed={previewBackground === value}
              data-preview-background={value}
              className="asset-preview-background size-5 shrink-0 rounded-sm border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-ring"
              onClick={() => onPreviewBackgroundChange(value)}
            />
          ))}
        </fieldset>
        <Button
          type="button"
          size="sm"
          disabled={busy || Boolean(review) || selected.length === 0}
          onClick={() => void download()}
        >
          {busy ? (
            <LoaderCircle
              size={13}
              className="animate-spin"
              aria-hidden="true"
            />
          ) : (
            <Download size={13} aria-hidden="true" />
          )}
          {msg("downloadAsset")}
        </Button>
      </div>
      {failures.length > 0 && (
        <details className="text-xs text-muted">
          <summary>{msg("batchSkippedFiles")}</summary>
          <ul>
            {[...skipped].map(([key, { failure, count }]) => (
              <li key={key} className="break-all">
                {failure.name}
                {count > 1 ? ` (×${count})` : ""} ·{" "}
                {msg(
                  statusMessageKey(
                    failure.status ??
                      (failure.reason === "signature_mismatch"
                        ? "invalid_svg"
                        : "source_unavailable"),
                  ),
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(status || (!compact && (busy || visible.length > MAX_BATCH_FILES))) && (
        <p role="status" className="text-xs text-muted">
          {status || (busy ? msg("batchPreparing") : msg("batchLimit"))}
        </p>
      )}
    </div>
  );
}
