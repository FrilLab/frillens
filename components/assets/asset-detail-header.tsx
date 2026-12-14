import { X } from "lucide-react";
import { assetDisplayName } from "../../lib/assets/font-name";
import type { VerificationProgressStore } from "../../lib/assets/verification-progress";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";
import { AssetTrustLabel } from "./asset-trust";

export function AssetDetailHeader({
  asset,
  metadata,
  onClose,
  actions,
  progressStore,
}: {
  asset: Asset;
  metadata: string;
  onClose: () => void;
  actions?: React.ReactNode;
  progressStore?: VerificationProgressStore | undefined;
}) {
  return (
    <DetailHeader
      name={assetDisplayName(asset)}
      originalName={asset.name}
      metadata={metadata}
      onClose={onClose}
      actions={actions}
    >
      <AssetTrustLabel
        asset={asset}
        showVerified
        badge
        progressStore={progressStore}
      />
    </DetailHeader>
  );
}

export function DetailHeader({
  name,
  originalName,
  metadata,
  onClose,
  children,
  actions,
}: {
  name: string;
  originalName?: string;
  metadata: string;
  onClose: () => void;
  children?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const closeLabel = chrome.i18n.getMessage("closeAssetDetail");
  return (
    <div className="flex min-w-0 shrink-0 items-start gap-2 border-b border-border/70 pb-2 text-xs">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="min-w-0 truncate text-[13px] font-semibold tracking-[-0.01em] text-foreground"
            title={
              originalName && originalName !== name
                ? `${name}\n${originalName}`
                : name
            }
          >
            {name}
          </span>
          {children}
        </div>
        {metadata && (
          <p
            className="truncate text-[11px] leading-tight text-muted tabular-nums"
            title={metadata}
          >
            {metadata}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0"
          aria-label={closeLabel}
          title={closeLabel}
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
