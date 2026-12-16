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
  badge = false,
}: {
  trust: "unverified" | "unsafe";
  reason: string;
  pending?: boolean;
  labelKey?: string;
  badge?: boolean;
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
  const toneClass = badge
    ? pending
      ? "rounded-full border border-border bg-accent/60 px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted hover:bg-accent"
      : trust === "unsafe"
        ? "rounded-full border border-red-600/30 bg-red-600/10 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-red-700 hover:bg-red-600/15 dark:border-red-400/30 dark:bg-red-400/10 dark:text-red-300 dark:hover:bg-red-400/20"
        : "rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-amber-700 hover:bg-amber-500/15 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300 dark:hover:bg-amber-400/20"
    : pending
      ? "rounded-sm text-xs text-muted"
      : trust === "unsafe"
        ? "rounded-sm text-xs font-semibold text-red-700 dark:text-red-400"
        : "rounded-sm text-xs text-amber-700 dark:text-amber-400";

  return (
    <Tooltip id={id} text={reason}>
      <button
        type="button"
        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${toneClass}`}
        aria-describedby={id}
      >
        {pending ? (
          <Clock size={11} aria-hidden="true" />
        ) : (
          <CircleHelp size={11} aria-hidden="true" />
        )}
        {label}
      </button>
    </Tooltip>
  );
}

export function AssetTrustLabel({
  asset,
  showVerified = false,
  badge = false,
  progressStore,
}: {
  asset: Asset;
  showVerified?: boolean;
  badge?: boolean;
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
  if (
    state !== "unsafe" &&
    asset.advancedMetadata?.kind === "model" &&
    asset.advancedMetadata.coverage === "structural"
  ) {
    return (
      <TrustHint
        trust="unverified"
        reason={chrome.i18n.getMessage("trustStructuralOnlyReason")}
        labelKey="trustStructuralOnly"
        badge={badge}
      />
    );
  }
  if (state === "verified" && !issue) {
    return showVerified ? (
      <span
        className={
          badge
            ? "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-green-600/25 bg-green-600/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-green-700 dark:border-green-400/25 dark:bg-green-400/10 dark:text-green-300"
            : "inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-green-700 dark:text-green-400"
        }
      >
        <CheckCircle2 size={11} aria-hidden="true" />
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
  const acquisitionLabelKey =
    state === "unverified"
      ? asset.acquisitionState === "permission_required"
        ? "hostAccessPermissionRequired"
        : asset.acquisitionState === "permission_denied"
          ? "hostAccessDenied"
          : asset.acquisitionState === "permission_revoked"
            ? "hostAccessRevoked"
            : asset.acquisitionState === "restricted"
              ? "hostAccessRestricted"
              : undefined
      : undefined;
  return (
    <TrustHint
      trust={state === "unsafe" ? "unsafe" : "unverified"}
      reason={chrome.i18n.getMessage(trustReason(asset))}
      pending={state === "pending"}
      badge={badge}
      {...(issue &&
      state !== "unsafe" &&
      (state === "verified" || !asset.advancedMetadata)
        ? { labelKey: issue }
        : acquisitionLabelKey
          ? { labelKey: acquisitionLabelKey }
          : {})}
    />
  );
}
