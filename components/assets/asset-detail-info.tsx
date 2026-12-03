import { Check, Copy, ExternalLink, Search } from "lucide-react";
import { useState } from "react";
import { assetTrust } from "../../lib/assets/asset-trust";
import {
  type AssetSourceDetails,
  aspectRatio,
  displayAssetSize,
  formatAssetBytes,
  googleLensSearchUrl,
} from "../../lib/assets/metadata";
import { httpUrl } from "../../lib/runtime/resource-bridge";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";
import { AssetTrustLabel } from "./asset-trust";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function AssetDetailInfo({
  asset,
  source,
}: {
  asset: Asset;
  source: AssetSourceDetails | null;
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const url = httpUrl(source?.url);
  const size = displayAssetSize(asset);
  const ratio = asset.dimensions
    ? aspectRatio(asset.dimensions.width, asset.dimensions.height)
    : null;
  const trust = assetTrust(asset);
  const rows = [
    {
      label: asset.size === null ? "detailObservedSize" : "detailFileSize",
      value: size === null ? "—" : `${formatAssetBytes(size)} · ${size} B`,
    },
    { label: "detailMime", value: source?.mime },
    { label: "detailHttpStatus", value: source?.httpStatus?.toString() },
    { label: "detailAspectRatio", value: ratio },
    {
      label: "detailSource",
      value: asset.sources.map((item) => msg(`source_${item}`)).join(" · "),
    },
  ].filter((row) => row.value);

  async function copySource() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url.href);
      setCopied(true);
      setError(false);
    } catch {
      setError(true);
    }
  }

  async function openTab(target: string) {
    try {
      await chrome.tabs.create({ url: target });
    } catch {
      setError(true);
    }
  }

  function openSource() {
    if (!url || trust === "unsafe") return;
    if (
      (trust !== "verified" || asset.format === "svg") &&
      !window.confirm(msg("detailOpenSourceConfirm"))
    ) {
      return;
    }
    void openTab(url.href);
  }

  function searchImage() {
    const target = googleLensSearchUrl(url?.href ?? null);
    if (target) {
      if (!window.confirm(msg("detailLensConfirm"))) return;
      void openTab(target);
    } else if (window.confirm(msg("detailLensManual"))) {
      void openTab("https://images.google.com/");
    }
  }

  return (
    <div className="shrink-0 space-y-2 rounded-md border border-border p-2">
      <div className="flex items-center justify-between gap-1">
        <span className="text-xs font-medium">{msg("detailSourceUrl")}</span>
        <div className="flex shrink-0 items-center gap-0.5">
          {url && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6"
                title={msg("detailCopyUrl")}
                aria-label={msg("detailCopyUrl")}
                onClick={() => void copySource()}
              >
                {copied ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6"
                disabled={trust === "unsafe"}
                title={msg("detailOpenSource")}
                aria-label={msg("detailOpenSource")}
                onClick={openSource}
              >
                <ExternalLink size={13} aria-hidden="true" />
              </Button>
            </>
          )}
          {["image", "animation", "vector"].includes(asset.category) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              title={msg("detailGoogleImages")}
              aria-label={msg("detailGoogleImages")}
              onClick={searchImage}
            >
              <Search size={13} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      <p className="select-all break-all font-mono text-[11px] text-muted">
        {url?.href ?? msg("detailNoSourceUrl")}
      </p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px]">
        {rows.map(({ label, value }) => (
          <div key={label} className="contents">
            <dt className="text-muted">{msg(label)}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
      <AssetTrustLabel asset={asset} />
      {error && (
        <p role="status" className="text-xs text-muted">
          {msg("detailActionFailed")}
        </p>
      )}
    </div>
  );
}
