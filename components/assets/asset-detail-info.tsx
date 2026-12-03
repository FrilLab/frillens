import { Check, Copy, ExternalLink, Search } from "lucide-react";
import { useState } from "react";
import type { BinaryDetails } from "../../lib/assets/binary-inspection";
import {
  type AssetSourceDetails,
  aspectRatio,
  displayAssetSize,
  formatAssetBytes,
  formatMediaDuration,
} from "../../lib/assets/metadata";
import {
  openLensTab,
  openOriginalTab,
  originalTabBlockReason,
} from "../../lib/assets/quick-actions";
import { httpUrl } from "../../lib/runtime/resource-bridge";
import type { Asset } from "../../types/asset";
import { Button } from "../ui/button";

const msg = (key: string) => chrome.i18n.getMessage(key);

export function AssetDetailInfo({
  asset,
  source,
  binaryDetails,
}: {
  asset: Asset;
  source: AssetSourceDetails | null;
  binaryDetails?: BinaryDetails | null;
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const url = httpUrl(source?.url);
  const blockedReason = originalTabBlockReason(asset, url?.href);
  const size = displayAssetSize(asset);
  const ratio = asset.dimensions
    ? aspectRatio(asset.dimensions.width, asset.dimensions.height)
    : null;
  const rows = [
    {
      label: asset.size === null ? "detailObservedSize" : "detailFileSize",
      value: size === null ? "—" : `${formatAssetBytes(size)} · ${size} B`,
    },
    { label: "detailMime", value: source?.mime },
    { label: "detailDetectedFormat", value: binaryDetails?.detected },
    { label: "detailContainer", value: binaryDetails?.container },
    { label: "detailVideoCodec", value: binaryDetails?.videoCodec },
    { label: "detailAudioCodec", value: binaryDetails?.audioCodec },
    {
      label: "detailBitrate",
      value: binaryDetails?.bitrate ? `${binaryDetails.bitrate} bps` : null,
    },
    {
      label: "detailFrameRate",
      value: binaryDetails?.frameRate ? `${binaryDetails.frameRate} FPS` : null,
    },
    {
      label: "detailSampleRate",
      value: binaryDetails?.sampleRate ? `${binaryDetails.sampleRate} Hz` : null,
    },
    { label: "detailChannels", value: binaryDetails?.channels },
    { label: "detailHttpStatus", value: source?.httpStatus?.toString() },
    { label: "detailAspectRatio", value: ratio },
    {
      label: "detailDuration",
      value: asset.duration ? formatMediaDuration(asset.duration) : null,
    },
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

  function openSource() {
    void openOriginalTab(asset, url?.href).catch(() => setError(true));
  }

  function searchImage() {
    void openLensTab(url?.href ?? null).catch(() => setError(true));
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
                disabled={Boolean(blockedReason)}
                tooltip={
                  blockedReason ? msg("detailBlocked") : msg("detailOpenSource")
                }
                dangerTooltip={Boolean(blockedReason)}
                aria-label={
                  blockedReason
                    ? msg("detailOpenBlocked")
                    : msg("detailOpenSource")
                }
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
      {error && (
        <p role="status" className="text-xs text-muted">
          {msg("detailActionFailed")}
        </p>
      )}
    </div>
  );
}
