import { useEffect, useRef, useState } from "react";
import {
  canAutoPreviewFont,
  createFontThumbnailQueue,
  makeFontThumbnail,
} from "../../lib/assets/font-thumbnail";
import { isFontFormat } from "../../lib/assets/font";
import type { Asset } from "../../types/asset";

const queue = createFontThumbnailQueue();

/** Shared font card: retain a static image, not a live font or iframe. */
export function FontThumbnail({
  asset,
  read,
}: {
  asset: Asset;
  read: (asset: Asset) => Promise<Blob>;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const latest = useRef(asset);
  latest.current = asset;
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<{ key: string; src: string } | null>(
    null,
  );
  const completed = useRef<string | null>(null);
  const key = `${asset.id}:${asset.revision ?? 0}:${asset.format}`;
  const eligible = canAutoPreviewFont(asset);

  useEffect(() => {
    const node = anchor.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(Boolean(entry?.isIntersecting));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || !eligible || completed.current === key) return;
    return queue.enqueue(async (signal) => {
      const current = latest.current;
      const currentKey = `${current.id}:${current.revision ?? 0}:${current.format}`;
      if (
        signal.aborted ||
        currentKey !== key ||
        !canAutoPreviewFont(current) ||
        !isFontFormat(current.format)
      )
        return;
      try {
        const blob = await read(current);
        signal.throwIfAborted();
        const src = await makeFontThumbnail(blob, current.format, signal);
        if (!signal.aborted) setResult({ key, src });
      } catch {
        // Session owns acquisition diagnostics. No unvalidated font fallback.
      } finally {
        if (!signal.aborted) completed.current = key;
      }
    });
  }, [eligible, key, read, visible]);

  const src = eligible && result?.key === key ? result.src : null;
  return (
    <span
      ref={anchor}
      className="asset-preview-background relative flex aspect-[3/2] w-full shrink-0 items-center justify-center overflow-hidden rounded-sm text-xs text-muted"
    >
      {src ? (
        <>
          <img
            src={src}
            data-font-thumbnail="true"
            alt=""
            className="absolute inset-0 size-full bg-white object-contain"
          />
          <span className="absolute bottom-1 text-[10px] text-neutral-600">
            {asset.format.toUpperCase()}
          </span>
        </>
      ) : (
        asset.format.toUpperCase()
      )}
    </span>
  );
}
