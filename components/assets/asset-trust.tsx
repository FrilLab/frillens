import { CircleHelp, LoaderCircle } from "lucide-react";
import { useId } from "react";
import {
  advancedPreviewIssue,
  assetTrust,
  needsPreviewVerification,
  trustReason,
} from "../../lib/assets/asset-trust";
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
        <CircleHelp size={12} aria-hidden="true" />
        {label}
      </button>
    </Tooltip>
  );
}

export function AssetTrustLabel({ asset }: { asset: Asset }) {
  const trust = assetTrust(asset);
  const issue = advancedPreviewIssue(asset);
  if (trust === "verified" && !issue) return null;
  if (
    (asset.status === "loading" ||
      asset.advancedThumbnailStatus === "checking") &&
    trust === "unverified"
  ) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted">
        <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
        {chrome.i18n.getMessage("trustChecking")}
      </span>
    );
  }
  return (
    <TrustHint
      trust={trust === "verified" ? "unverified" : trust}
      reason={chrome.i18n.getMessage(trustReason(asset))}
      pending={needsPreviewVerification(asset)}
      {...(issue &&
      trust !== "unsafe" &&
      (trust === "verified" || !asset.advancedMetadata)
        ? { labelKey: issue }
        : {})}
    />
  );
}
