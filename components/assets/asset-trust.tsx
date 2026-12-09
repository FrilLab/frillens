import { CheckCircle2, CircleHelp, Clock, LoaderCircle } from "lucide-react";
import { useCallback, useId, useSyncExternalStore } from "react";
import {
  advancedPreviewIssue,
  assetVerificationState,
  trustReason,
} from "../../lib/assets/asset-trust";
import type { VerificationProgressStore } from "../../lib/assets/verification-progress";
import type { Asset } from "../../types/asset";
import { Tooltip } from "../ui/tooltip";

export function TrustHint({
  trust,
  reason,
  pending = false,
  labelKey,
}: {
  trust: "unverified" | "unsafe";
  reason: string;
  pending?: boolean;
  labelKey?: string;
}) {
  const id = useId();
  const label = chrome.i18n.getMessage(
    labelKey ??
      (pending
        ? "trustNotChecked"
        : trust === "unsafe"
          ? "trustUnsafe"
          : "trustUnverified"),
  );

  return (
    <Tooltip id={id} text={reason}>
      <button
        type="button"
        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-sm text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${pending ? "text-muted" : trust === "unsafe" ? "font-semibold text-red-700 dark:text-red-400" : "text-amber-700 dark:text-amber-400"}`}
        aria-describedby={id}
      >
        {pending ? (
          <Clock size={12} aria-hidden="true" />
        ) : (
          <CircleHelp size={12} aria-hidden="true" />
        )}
        {label}
      </button>
    </Tooltip>
  );
}

export function AssetTrustLabel({
  asset,
  showVerified = false,
  progressStore,
}: {
  asset: Asset;
  showVerified?: boolean;
  progressStore?: VerificationProgressStore | undefined;
}) {
  const subscribe = useCallback(
    (listener: () => void) =>
      progressStore?.subscribe(asset.id, listener) ?? (() => {}),
    [asset.id, progressStore],
  );
  const progress = useSyncExternalStore(
    subscribe,
    () => progressStore?.get(asset.id),
    () => undefined,
  );
  const state = assetVerificationState(asset);
  const issue = advancedPreviewIssue(asset);
  if (state === "verified" && !issue) {
    if (
      asset.category === "model" &&
      asset.originalDownloadState === "unverified_allowed"
    ) {
      return showVerified ? (
        <TrustHint
          trust="unverified"
          reason={chrome.i18n.getMessage("trustStructuralOnlyReason")}
          labelKey="trustStructuralOnly"
        />
      ) : null;
    }
    return showVerified ? (
      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-green-700 dark:text-green-400">
        <CheckCircle2 size={12} aria-hidden="true" />
        {chrome.i18n.getMessage("trustVerified")}
        {progressStore && <span className="tabular-nums">100%</span>}
      </span>
    ) : null;
  }
  if (state !== "unsafe" && progress !== undefined) {
    const label = chrome.i18n.getMessage("trustChecking");
    return (
      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted">
        <progress
          aria-label={label}
          className="h-1 w-8 appearance-none overflow-hidden rounded-full bg-muted/20 [&::-moz-progress-bar]:bg-[#1186ce] [&::-webkit-progress-bar]:bg-muted/20 [&::-webkit-progress-value]:bg-[#1186ce]"
          max={100}
          value={progress}
        />
        <span className="tabular-nums">{progress}%</span>
      </span>
    );
  }
  if (state === "verifying") {
    return (
      <span
        role="status"
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted"
      >
        <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
        {chrome.i18n.getMessage("trustChecking")}
      </span>
    );
  }
  return (
    <TrustHint
      trust={state === "unsafe" ? "unsafe" : "unverified"}
      reason={chrome.i18n.getMessage(trustReason(asset))}
      pending={state === "pending"}
      {...(issue &&
      state !== "unsafe" &&
      (state === "verified" || !asset.advancedMetadata)
        ? { labelKey: issue }
        : {})}
    />
  );
}
