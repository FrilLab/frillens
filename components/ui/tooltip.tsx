import { type ReactNode, useEffect, useRef, useState } from "react";

/** Use the browser top layer to avoid clipping in scrollable extension views. */
export function Tooltip({
  id,
  text,
  wide = false,
  children,
}: {
  id: string;
  text: string;
  wide?: boolean;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const popover = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const element = popover.current;
    const target = anchor.current;
    if (!open || !element || !target) return;
    element.showPopover();
    const rect = target.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(rect.right - width, window.innerWidth - width - 8),
    );
    const above = rect.top - height - 6;
    const top = Math.max(
      8,
      Math.min(
        above >= 8 ? above : rect.bottom + 6,
        window.innerHeight - height - 8,
      ),
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;

    const close = () => setOpen(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", escape);
    return () => {
      element.hidePopover();
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <span
      ref={anchor}
      className="inline-flex shrink-0"
      onPointerEnter={() => setOpen(true)}
      onPointerLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      <span
        ref={popover}
        id={id}
        role="tooltip"
        popover="manual"
        className={`pointer-events-none fixed inset-auto m-0 whitespace-pre-line rounded-md border border-border bg-background p-2 text-left text-xs leading-relaxed text-foreground shadow-md ${wide ? "w-[min(320px,calc(100vw-16px))]" : "max-w-[min(240px,calc(100vw-16px))]"}`}
      >
        {text}
      </span>
    </span>
  );
}
