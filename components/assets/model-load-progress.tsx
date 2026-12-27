import { LoaderCircle } from "lucide-react";
import { useSyncExternalStore } from "react";
import { formatAssetBytes } from "../../lib/assets/metadata";
import {
  type ModelProgressStore,
  modelProgressPercent,
} from "../../lib/assets/model-progress";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);

/** Spinner, current step and completed share while a model opens. */
export function ModelLoadProgress({
  store,
  onCancel,
}: {
  store: ModelProgressStore;
  onCancel?: (() => void) | undefined;
}) {
  const progress = useSyncExternalStore(store.subscribe, store.get);
  if (!progress) return null;
  const percent = modelProgressPercent(progress);
  const stage = msg(`modelProgress_${progress.stage}`);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 rounded-lg bg-background px-6">
      <LoaderCircle
        size={22}
        className="animate-spin text-[#1186ce] dark:text-[#5cc0ff]"
        aria-hidden="true"
      />
      <div className="w-full max-w-56 space-y-1.5 text-xs">
        <div className="flex items-baseline justify-between gap-2">
          <span role="status" className="text-foreground">
            {stage}
          </span>
          <span className="font-medium text-foreground tabular-nums">
            {percent}%
          </span>
        </div>
        <div
          role="progressbar"
          aria-label={stage}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1.5 overflow-hidden rounded-full bg-border"
        >
          <div
            className="h-full rounded-full bg-[#1186ce] transition-[width] duration-200 motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </div>
        <p className="h-4 text-muted tabular-nums">
          {progress.stage === "download" &&
            progress.total > 0 &&
            `${formatAssetBytes(progress.completed)} / ${formatAssetBytes(progress.total)}`}
        </p>
      </div>
      {onCancel && (
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>
          {msg("cancelBatch")}
        </Button>
      )}
    </div>
  );
}
