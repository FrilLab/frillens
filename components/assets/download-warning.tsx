import { CircleHelp, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import type { ReviewedAsset } from "../../lib/assets/batch";
import { Button } from "../ui/button";

export function DownloadWarning({
  items,
  onCancel,
  onConfirm,
}: {
  items: ReviewedAsset[];
  onCancel: () => void;
  onConfirm: (verifiedOnly: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const verified = items.filter((item) => item.trust === "verified").length;
  const unverified = items.filter((item) => item.trust === "unverified").length;
  const unsafe = items.filter((item) => item.trust === "unsafe").length;
  const msg = chrome.i18n.getMessage;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-sm space-y-3 rounded-lg border border-border bg-background p-4 text-foreground shadow-lg backdrop:bg-black/50"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={titleId} className="flex items-center gap-2 text-sm font-medium">
        <TriangleAlert size={16} aria-hidden="true" />
        {msg("trustDownloadWarning")}
      </h2>
      <p className="text-xs text-muted">{msg("trustDownloadNote")}</p>
      <div className="space-y-1 text-xs">
        <div className="flex justify-between">
          <span>{msg("trustVerified")}</span>
          <span>{verified}</span>
        </div>
        <div className="flex justify-between">
          <span
            className="inline-flex items-center gap-1"
            title={msg("trustUnavailableReason")}
          >
            <CircleHelp size={12} aria-hidden="true" />
            {msg("trustUnverified")}
          </span>
          <span>{unverified}</span>
        </div>
        <div className="flex justify-between">
          <span
            className="inline-flex items-center gap-1"
            title={msg("trustUnsafeReason")}
          >
            <CircleHelp size={12} aria-hidden="true" />
            {msg("trustUnsafe")}
          </span>
          <span>{unsafe}</span>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {msg("cancelBatch")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onConfirm(true)}
        >
          {msg("trustVerifiedOnly")}
        </Button>
        <Button type="button" size="sm" onClick={() => onConfirm(false)}>
          {msg("trustDownloadAll")}
        </Button>
      </div>
    </dialog>
  );
}
