import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type CardMeasurement,
  GRID_EAGER_ITEMS,
  GRID_GAP,
  layoutAssetGrid,
  visibleGridIndices,
} from "../../lib/assets/virtual-grid";

function MeasuredCard({
  itemKey,
  width,
  top,
  left,
  eager,
  measure,
  focus,
  children,
}: {
  itemKey: string;
  width: number;
  top: number;
  left: number;
  eager: boolean;
  measure: (key: string, value: CardMeasurement) => void;
  focus: (key: string, active: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
      if (rect.height > 0 && rect.width > 0) {
        measure(itemKey, { width: rect.width, height: rect.height });
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [itemKey, measure]);

  return (
    <ul
      ref={ref}
      className={eager ? "min-w-0" : "absolute min-w-0"}
      style={eager ? undefined : { top, left, width }}
      onFocusCapture={() => focus(itemKey, true)}
      onBlurCapture={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          focus(itemKey, false);
        }
      }}
    >
      {children}
    </ul>
  );
}

interface Viewport {
  width: number;
  top: number;
  bottom: number;
  columns: number;
}

/** Only viewport rows and explicitly pinned cards have mounted React content. */
export function VirtualAssetGrid<T>({
  items,
  itemKey,
  expanded,
  pinnedKey,
  renderItem,
}: {
  items: readonly T[];
  itemKey: (item: T) => string;
  expanded: boolean;
  pinnedKey?: string | undefined;
  renderItem: (item: T, onBusyChange: (busy: boolean) => void) => ReactNode;
}) {
  const outer = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Viewport>({
    width: 360,
    top: 0,
    bottom: 600,
    columns: 2,
  });
  const [measurements, setMeasurements] = useState<
    ReadonlyMap<string, CardMeasurement>
  >(() => new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [focused, setFocused] = useState<string | null>(null);

  useLayoutEffect(() => {
    const root = outer.current;
    const content = canvas.current;
    if (!root || !content) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const width = content.clientWidth;
      if (!width) return; // A hidden detail grid retains its last window.
      const rect = content.getBoundingClientRect();
      let clipTop = 0;
      let clipBottom = window.innerHeight;
      for (
        let node: HTMLElement | null = root;
        node;
        node = node.parentElement
      ) {
        const overflow = window.getComputedStyle(node).overflowY;
        if (["auto", "scroll", "hidden", "clip"].includes(overflow)) {
          const clip = node.getBoundingClientRect();
          clipTop = Math.max(clipTop, clip.top);
          clipBottom = Math.min(clipBottom, clip.bottom);
        }
      }
      const next = {
        width,
        top: Math.max(0, clipTop - rect.top),
        bottom: Math.max(0, clipBottom - rect.top),
        columns: expanded && window.innerWidth >= 640 ? 3 : 2,
      };
      setViewport((previous) =>
        previous.width === next.width &&
        previous.top === next.top &&
        previous.bottom === next.bottom &&
        previous.columns === next.columns
          ? previous
          : next,
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(schedule);
    observer?.observe(root);
    observer?.observe(content);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [expanded]);

  const measure = useCallback((key: string, value: CardMeasurement) => {
    setMeasurements((previous) => {
      const old = previous.get(key);
      if (
        old &&
        Math.abs(old.width - value.width) < 0.5 &&
        Math.abs(old.height - value.height) < 0.5
      )
        return previous;
      const next = new Map(previous);
      if (next.size >= 8192 && !next.has(key)) {
        const first = next.keys().next().value;
        if (first !== undefined) next.delete(first);
      }
      next.set(key, value);
      return next;
    });
  }, []);

  const focus = useCallback((key: string, active: boolean) => {
    setFocused((previous) =>
      active ? key : previous === key ? null : previous,
    );
  }, []);

  const pin = (key: string, active: boolean) => {
    setBusy((previous) => {
      const next = new Set(previous);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const pinned = new Set(busy);
  if (focused !== null) pinned.add(focused);
  if (pinnedKey !== undefined) pinned.add(pinnedKey);
  const keys = items.map(itemKey);
  const eager = items.length <= GRID_EAGER_ITEMS;
  const layout = layoutAssetGrid(
    keys,
    viewport.width,
    viewport.columns,
    measurements,
  );
  const visible = visibleGridIndices(
    layout.rows,
    keys,
    viewport.top,
    viewport.bottom,
    pinned,
  );

  return (
    <section
      ref={outer}
      aria-label={chrome.i18n.getMessage("assetGridScroll")}
      className={expanded ? "min-w-0" : "max-h-72 overflow-y-auto pr-0.5"}
    >
      <div
        ref={canvas}
        className={
          eager
            ? `grid auto-rows-max grid-cols-2 items-start gap-2 ${expanded ? "sm:grid-cols-3" : ""}`
            : "relative"
        }
        style={eager ? undefined : { height: layout.height }}
      >
        {visible.map(({ index, top, column }) => {
          const item = items[index];
          const key = keys[index];
          if (item === undefined || key === undefined) return null;
          return (
            <MeasuredCard
              key={key}
              itemKey={key}
              width={layout.cardWidth}
              top={top}
              left={column * (layout.cardWidth + GRID_GAP)}
              eager={eager}
              measure={measure}
              focus={focus}
            >
              {renderItem(item, (active) => pin(key, active))}
            </MeasuredCard>
          );
        })}
      </div>
    </section>
  );
}
