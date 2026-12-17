import { type ReactNode, useEffect, useRef, useState } from "react";

/** Use the browser top layer to avoid clipping in scrollable extension views. */
export function Tooltip({
  id,
  text,
  wide = false,
  danger = false,
  className = "inline-flex shrink-0",
  children,
}: {
  id: string;
  text: string;
  wide?: boolean;
  danger?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const popover = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const target = anchor.current;
    if (!target) return;
    // Observe the real button's focus and pointer presence, without turning
    // the surrounding span into another interactive control.
    const show = () => setOpen(true);
    const hide = () => setOpen(false);
    target.addEventListener("pointerenter", show);
    target.addEventListener("pointerleave", hide);
    target.addEventListener("focusin", show);
    target.addEventListener("focusout", hide);
    return () => {
      target.removeEventListener("pointerenter", show);
      target.removeEventListener("pointerleave", hide);
      target.removeEventListener("focusin", show);
      target.removeEventListener("focusout", hide);
    };
  }, []);

  useEffect(() => {
    const element = popover.current;
    const target = anchor.current;
    if (!open || !element || !target) return;
    if (typeof element.showPopover === "function") element.showPopover();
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
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", handleEscape);
    return () => {
      if (typeof element.hidePopover === "function") element.hidePopover();
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [open]);

  return (
    <span ref={anchor} className={className}>
      {children}
      <span
        ref={popover}
        id={id}
        role="tooltip"
        popover="manual"
        className={`pointer-events-none fixed inset-auto m-0 whitespace-pre-line rounded-md border border-border bg-background p-2 text-left text-xs leading-relaxed shadow-md ${danger ? "font-semibold text-red-700 dark:text-red-400" : "text-foreground"} ${wide ? "w-[min(320px,calc(100vw-16px))]" : "max-w-[min(240px,calc(100vw-16px))]"}`}
      >
        {text}
      </span>
    </span>
  );
}
