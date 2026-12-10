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
    <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span
          className="min-w-0 truncate font-medium"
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
      <span
        className="min-w-0 max-w-[48%] truncate text-right text-[11px] text-muted"
        title={metadata}
      >
        {metadata}
      </span>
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
  );
}
