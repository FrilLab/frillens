import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { advancedPreviewIssue, assetTrust } from "../../lib/assets/asset-trust";
import { base64Bytes } from "../../lib/assets/base64";
import { classifyAssetMimeType } from "../../lib/assets/classify";
import { isFontFormat } from "../../lib/assets/font";
import {
  canAutoThumbnail,
  thumbnailKey,
} from "../../lib/assets/thumbnail-policy";
import type { ThumbnailStore } from "../../lib/assets/thumbnail-queue";
import type { Asset } from "../../types/asset";

export type AdvancedThumbnailRead = (
  asset: Asset,
  signal: AbortSignal,
  render: (blob: Blob, signal: AbortSignal) => Promise<Blob>,
) => Promise<Blob>;

export function AdvancedThumbnail({
  asset,
  store,
  read,
  paused,
}: {
  asset: Asset;
  store: ThumbnailStore;
  read: AdvancedThumbnailRead;
  paused: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const latest = useRef(asset);
  latest.current = asset;
  const key = thumbnailKey(asset);
  const eligible =
    canAutoThumbnail(asset) &&
    (asset.category !== "font" || assetTrust(asset) === "verified");
  const subscribe = useCallback(
    (notify: () => void) => store.subscribe(key, notify),
    [store, key],
  );
  const snapshot = useCallback(() => store.get(key), [store, key]);
  const src = useSyncExternalStore(subscribe, snapshot);
  const issue =
    asset.category === "model" ? advancedPreviewIssue(asset) : undefined;
  const failureReason = asset.modelPreviewFailure
    ? chrome.i18n.getMessage(`modelPreviewFailure_${asset.modelPreviewFailure}`)
    : undefined;
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    const observer = new IntersectionObserver(
      ([entry]) => setNear(Boolean(entry?.isIntersecting)),
      { rootMargin: "160px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!near || !visible || paused || !eligible) return;
    return store.request(key, async (signal) => {
      const current = latest.current;
      if (key !== thumbnailKey(current)) throw new Error("stale thumbnail");
      const { format } = current;
      return read(current, signal, async (blob, lifetime) => {
        lifetime.throwIfAborted();
        const acquiredFormat = classifyAssetMimeType(blob.type)?.format;
        if (
          current.category === "font" &&
          acquiredFormat &&
          isFontFormat(acquiredFormat)
        ) {
          const { makeFontThumbnail } = await import(
            "../../lib/assets/font-thumbnail"
          );
          lifetime.throwIfAborted();
          const src = await makeFontThumbnail(
            blob,
            acquiredFormat,
            lifetime,
            false,
          );
          const bytes = base64Bytes(src.slice(src.indexOf(",") + 1));
          return new Blob([bytes], { type: "image/png" });
        }
        if (format === "glb" || format === "gltf") {
          const { renderModelThumbnail } = await import(
            "../../lib/rendering/model-thumbnail"
          );
          return renderModelThumbnail(blob, format, lifetime);
        }
        const { renderTextureThumbnail } = await import(
          "../../lib/rendering/texture-thumbnail"
        );
        return renderTextureThumbnail(blob, lifetime);
      });
    });
  }, [eligible, key, near, paused, read, store, visible]);

  return (
    <span
      ref={ref}
      className="asset-preview-background relative flex aspect-[3/2] w-full shrink-0 items-center justify-center overflow-hidden rounded-sm text-xs text-muted"
    >
      {src ? (
        <>
          <img
            src={src}
            data-font-thumbnail={asset.category === "font" ? "true" : undefined}
            data-advanced-thumbnail={asset.format}
            alt=""
            className={`absolute inset-0 size-full object-contain ${asset.category === "font" ? "bg-white" : ""}`}
          />
          {asset.category === "model" &&
            asset.previewState?.status === "reduced" && (
              <span className="absolute bottom-1 right-1 rounded bg-background/90 px-1 text-[10px] text-[#1186ce]">
                {chrome.i18n.getMessage("modelPreviewReduced")}
              </span>
            )}
          {asset.category === "font" && (
            <span className="absolute bottom-1 text-[10px] text-neutral-600">
              {asset.format.toUpperCase()}
            </span>
          )}
        </>
      ) : (
        <span title={failureReason}>
          {issue ? chrome.i18n.getMessage(issue) : asset.format.toUpperCase()}
        </span>
      )}
    </span>
  );
}
