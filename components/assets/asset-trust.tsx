import { CircleHelp, LoaderCircle } from "lucide-react";
import { useId } from "react";
import {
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
}: {
  trust: "unverified" | "unsafe";
  reason: string;
  pending?: boolean;
}) {
  const id = useId();
  const label = chrome.i18n.getMessage(
    pending
      ? "trustNotChecked"
      : trust === "unsafe"
        ? "trustUnsafe"
        : "trustUnverified",
  );

  return () => {
      element.hidePopover();
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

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
  if (trust === "verified") return null;
  if (asset.status === "loading" && trust === "unverified") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted">
        <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
        {chrome.i18n.getMessage("trustChecking")}
      </span>
    );
  }
  return (
    <TrustHint
      trust={trust}
      reason={chrome.i18n.getMessage(trustReason(asset))}
      pending={needsPreviewVerification(asset)}
    />
  );
}
