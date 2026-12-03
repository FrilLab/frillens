import { CheckCircle, CircleHelp, LoaderCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  assetTrust,
  needsPreviewVerification,
  trustReason,
} from "../../lib/assets/asset-trust";
import type { Asset } from "../../types/asset";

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
  const trigger = useRef<HTMLButtonElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const label = chrome.i18n.getMessage(
    pending
      ? "trustNotChecked"
      : trust === "unsafe"
        ? "trustUnsafe"
        : "trustUnverified",
  );

  useEffect(() => {
    const element = tooltip.current;
    const anchor = trigger.current;
    if (!open || !element || !anchor) return;
    element.showPopover();
    const rect = anchor.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - width - 8),
    );
    const above = rect.top - height - 6;
    const top = Math.max(
      8,
      Math.min(
        above >= 8 ? above : rect.bottom + 6,
        window.innerHeight - height - 8,
      ),
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;

    const close = () => setOpen(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      element.hidePopover();
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <span className="inline-flex min-w-0">
      <button
        ref={trigger}
        type="button"
        className={`inline-flex items-center gap-1 rounded-sm text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${pending ? "text-muted" : trust === "unsafe" ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-400"}`}
        aria-describedby={id}
        onPointerEnter={() => setOpen(true)}
        onPointerLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
        }}
      >
        <CircleHelp size={12} aria-hidden="true" />
        {label}
      </button>
      <span
        ref={tooltip}
        id={id}
        role="tooltip"
        popover="manual"
        className="pointer-events-none fixed inset-auto m-0 max-w-[min(240px,calc(100vw-16px))] whitespace-normal rounded-md border border-border bg-background p-2 text-left text-xs leading-relaxed text-foreground shadow-md"
      >
        {reason}
      </span>
    </span>
  );
}

export function AssetTrustLabel({
  asset,
  showVerified = false,
}: {
  asset: Asset;
  showVerified?: boolean;
}) {
  const trust = assetTrust(asset);
  if (trust === "verified") {
    return showVerified ? (
      <span className="inline-flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
        <CheckCircle size={12} aria-hidden="true" />
        {chrome.i18n.getMessage("trustVerified")}
      </span>
    ) : null;
  }
  if (asset.status === "loading" && trust === "unverified") {
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted">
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
