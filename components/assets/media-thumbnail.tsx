import { Film, Music } from "lucide-react";
import { formatMediaDuration } from "../../lib/assets/metadata";
import type { Asset } from "../../types/asset";

/** Media cards do not start a new media fetch or autoplay while scrolling. */
export function MediaThumbnail({ asset }: { asset: Asset }) {
  const Icon = asset.category === "audio" ? Music : Film;
  return (
    <span className="asset-preview-background flex aspect-[3/2] w-full flex-col items-center justify-center gap-1 overflow-hidden rounded-sm text-muted">
      <Icon size={24} aria-hidden="true" />
      <span className="text-[11px] font-medium">
        {asset.duration
          ? formatMediaDuration(asset.duration)
          : asset.format.toUpperCase()}
      </span>
    </span>
  );
}
