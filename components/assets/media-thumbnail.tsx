import { Film, Music } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { assetTrust } from "../../lib/assets/asset-trust";
import { formatMediaDuration } from "../../lib/assets/metadata";
import type { Asset } from "../../types/asset";

/** Use a poster or native first frame only for visible ordinary media.
 * Never autoplay, copy cross-origin pixels, or use the frame as validation. */
export function MediaThumbnail({
  asset,
  source,
  probe,
}: {
  asset: Asset;
  source: string | null;
  probe?: (asset: Asset) => Promise<void>;
}) {
  const Icon = asset.category === "audio" ? Music : Film;
  const anchor = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [frameFailed, setFrameFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const latest = useRef({ asset, probe });
  latest.current = { asset, probe };
  const allowed = Boolean(
    source && !asset.mediaStatus && assetTrust(asset) !== "unsafe",
  );

  useEffect(() => {
    const element = anchor.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(Boolean(entry?.isIntersecting));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || !allowed) return;
    const { asset: current, probe: request } = latest.current;
    void request?.(current);
  }, [visible, allowed]);

  const poster = allowed && !posterFailed ? asset.poster : undefined;
  const frame =
    visible &&
    allowed &&
    asset.category === "video" &&
    !poster &&
    !frameFailed &&
    source;
  return (
    <span
      ref={anchor}
      className="asset-preview-background relative flex aspect-[3/2] w-full shrink-0 flex-col items-center justify-center gap-1 overflow-hidden rounded-sm text-muted"
    >
      <Icon size={24} aria-hidden="true" />
      <span className="text-[11px] font-medium">
        {asset.duration
          ? formatMediaDuration(asset.duration)
          : asset.format.toUpperCase()}
      </span>
      {visible && poster && (
        <img
          src={poster}
          alt=""
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-contain"
          onError={() => setPosterFailed(true)}
        />
      )}
      {frame && (
        <video
          src={source}
          muted
          playsInline
          preload="metadata"
          disablePictureInPicture
          tabIndex={-1}
          className={`pointer-events-none absolute inset-0 size-full object-contain ${ready ? "opacity-100" : "opacity-0"}`}
          onLoadedMetadata={({ currentTarget: video }) => {
            if (
              !Number.isFinite(video.duration) ||
              video.videoWidth * video.videoHeight > 40_000_000
            ) {
              setFrameFailed(true);
              return;
            }
            if (video.readyState < 2 && video.duration > 0)
              video.currentTime = Math.min(0.01, video.duration / 2);
          }}
          onLoadStart={() => setReady(false)}
          onLoadedData={({ currentTarget: video }) => {
            video.pause();
            setReady(true);
          }}
          onEncrypted={() => setFrameFailed(true)}
          onError={() => setFrameFailed(true)}
        />
      )}
    </span>
  );
}
