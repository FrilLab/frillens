import { X } from "lucide-react";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";
import { AssetTrustLabel } from "./asset-trust";

export function AssetDetailHeader({
  asset,
  metadata,
  onClose,
}: {
  asset: Asset;
  metadata: string;
  onClose: () => void;
}) {
  const closeLabel = chrome.i18n.getMessage("closeAssetDetail");
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="min-w-0 truncate font-medium" title={asset.name}>
          {asset.name}
        </span>
        <AssetTrustLabel asset={asset} />
      </div>
      <span
        className="min-w-0 max-w-[48%] truncate text-right text-[11px] text-muted"
        title={metadata}
      >
        {metadata}
      </span>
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
