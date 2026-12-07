import { Layers } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { materialThumbnailKey } from "../../lib/assets/material-thumbnail-policy";
import type { PopupSession } from "../../lib/assets/popup";
import type { ThumbnailStore } from "../../lib/assets/thumbnail-queue";
import type { MaterialGroup } from "../../types/semantic";

export function MaterialGroupThumbnail({
  group,
  session,
  store,
}: {
  group: MaterialGroup;
  session: PopupSession;
  store: ThumbnailStore;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const latest = useRef(group);
  latest.current = group;
  const [visible, setVisible] = useState(() => !document.hidden);
  const [near, setNear] = useState(false);
  const key = materialThumbnailKey(group);
  const subscribe = useCallback(
    (notify: () => void) => store.subscribe(key, notify),
    [key, store],
  );
  const snapshot = useCallback(() => store.get(key), [key, store]);
  const src = useSyncExternalStore(subscribe, snapshot);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    const observer = new IntersectionObserver(
      ([entry]) => setNear(Boolean(entry?.isIntersecting)),
      { rootMargin: "0px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!near || !visible) return;
    return store.request(key, async (signal) => {
      const current = latest.current;
      if (materialThumbnailKey(current) !== key)
        throw new Error("stale material thumbnail");
      const { buildMaterialThumbnail } = await import(
        "../../lib/assets/material-thumbnail"
      );
      signal.throwIfAborted();
      return buildMaterialThumbnail(current, session, signal);
    });
  }, [key, near, session, store, visible]);

  return (
    <span
      ref={ref}
      className="asset-preview-background relative flex aspect-[3/2] w-full shrink-0 items-center justify-center overflow-hidden rounded-sm text-muted"
    >
      {src ? (
        <img
          src={src}
          alt=""
          data-material-thumbnail=""
          title={chrome.i18n.getMessage("materialPreviewHint")}
          className="absolute inset-0 size-full object-contain"
        />
      ) : (
        <Layers size={24} strokeWidth={1.5} aria-hidden="true" />
      )}
    </span>
  );
}
