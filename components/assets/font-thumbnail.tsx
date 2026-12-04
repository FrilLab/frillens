import { useEffect, useRef, useState } from "react";
import { isFontFormat } from "../../lib/assets/font";
import {
  canAutoPreviewFont,
  canAutoVerifyFont,
  createFontThumbnailQueue,
  makeFontThumbnail,
} from "../../lib/assets/font-thumbnail";
import type { Asset } from "../../types/asset";

const queue = createFontThumbnailQueue();

/** Shared font card: retain a static image, not a live font or iframe. */
export function FontThumbnail({
  asset,
  read,
  allowUnknownSize = false,
}: {
  asset: Asset;
  read: (asset: Asset) => Promise<Blob>;
  allowUnknownSize?: boolean;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const latest = useRef(asset);
  latest.current = asset;
  const [seen, setSeen] = useState(false);
  const [result, setResult] = useState<{ key: string; src: string } | null>(
    null,
  );
  const completed = useRef<{
    key: string;
    ready: boolean;
    rendered: boolean;
  } | null>(null);
  const key = `${asset.id}:${asset.revision ?? 0}:${asset.format}`;
  const eligible = canAutoVerifyFont(asset, allowUnknownSize);
  const retryAfterExplicitRead =
    asset.status === "ready" &&
    completed.current?.key === key &&
    !completed.current.ready &&
    !completed.current.rendered;

  useEffect(() => {
    const node = anchor.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setSeen(true);
        observer.disconnect();
      },
      { rootMargin: "160px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (
      !seen ||
      !eligible ||
      (completed.current?.key === key && !retryAfterExplicitRead)
    )
      return;
    return queue.enqueue(async (signal) => {
      const current = latest.current;
      const currentKey = `${current.id}:${current.revision ?? 0}:${current.format}`;
      if (
        signal.aborted ||
        currentKey !== key ||
        !canAutoVerifyFont(current, allowUnknownSize) ||
        !isFontFormat(current.format)
      )
        return;
      let acquired = false;
      let rendered = false;
      try {
        const blob = await read(current);
        signal.throwIfAborted();
        acquired = true;
        // The verified source must remain within the existing font byte cap.
        if (!canAutoPreviewFont({ ...current, size: blob.size })) return;
        const src = await makeFontThumbnail(blob, current.format, signal);
        if (!signal.aborted) {
          rendered = true;
          setResult({ key, src });
        }
      } catch {
        // Session owns acquisition diagnostics. No unvalidated font fallback.
      } finally {
        if (!signal.aborted)
          completed.current = { key, ready: acquired, rendered };
      }
    });
  }, [allowUnknownSize, eligible, key, read, retryAfterExplicitRead, seen]);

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
