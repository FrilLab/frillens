import { CircleHelp } from "lucide-react";
import { assetTrust, trustReason } from "../../lib/assets/asset-trust";
import type { Asset } from "../../types/asset";

export function AssetTrustLabel({ asset }: { asset: Asset }) {
  const trust = assetTrust(asset);
  if (trust === "verified") return null;
  const msg = chrome.i18n.getMessage;
  const label = msg(trust === "unsafe" ? "trustUnsafe" : "trustUnverified");
  const reason = msg(trustReason(asset));
  return (
    <span
      className={`inline-flex items-center gap-1 text-xs ${trust === "unsafe" ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-400"}`}
      title={reason}
    >
      <CircleHelp size={12} aria-hidden="true" />
      {label}
      <span className="sr-only">: {reason}</span>
    </span>
  );
}
