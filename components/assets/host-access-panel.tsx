import {
  ChevronDown,
  LoaderCircle,
  MoreVertical,
  RotateCw,
  Shield,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { isPendingHostAccessGroup } from "../../lib/assets/host-access";
import { formatHostPatternLabel } from "../../lib/runtime/http-url";
import type {
  AcquisitionState,
  AssetSummaryCounts,
  HostAccessGroup,
} from "../../types/asset";
import { Button } from "../ui/button";
import { Tooltip } from "../ui/tooltip";

const msg = (key: string, sub?: string | string[]) =>
  chrome.i18n.getMessage(key, sub);

function formatGroupCount(count: number, imagesOnly: boolean): string {
  if (imagesOnly) {
    return count === 1
      ? msg("hostAccessImageCountSingle")
      : msg("hostAccessImageCount", String(count));
  }
  return count === 1
    ? msg("hostAccessAssetCountSingle")
    : msg("hostAccessAssetCount", String(count));
}

export function AssetSummaryStrip({
  counts,
  groups,
  requestingPatterns,
  announcement,
  sessionKey,
  expandedLayout = false,
  onAllowHost,
  onRetryAllUnavailable,
  showRetryAll = false,
  disabled = false,
}: {
  counts: AssetSummaryCounts;
  groups: readonly HostAccessGroup[];
  requestingPatterns: ReadonlySet<string>;
  announcement: string;
  sessionKey: string;
  expandedLayout?: boolean;
  onAllowHost: (pattern: string) => void;
  onRetryAllUnavailable?: () => void;
  showRetryAll?: boolean;
  disabled?: boolean;
}) {
  const popoverId = useId();
  const containerRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const prevSessionKeyRef = useRef(sessionKey);

  // Deduplicate by exact pattern defensively and show only actionable pending hosts.
  const seenPatterns = new Set<string>();
  const pendingGroups: HostAccessGroup[] = [];
  for (const group of groups) {
    if (seenPatterns.has(group.pattern)) continue;
    seenPatterns.add(group.pattern);
    const merged =
      !group.permissionGranted && requestingPatterns.has(group.pattern)
        ? { ...group, status: "requesting" as const }
        : group;
    if (isPendingHostAccessGroup(merged)) {
      pendingGroups.push(merged);
    }
  }
  const awaitingTotal = pendingGroups.reduce(
    (sum, group) => sum + group.awaitingCount,
    0,
  );

  // Reset open/closed preference when switching documents/sessions.
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      setOpen(false);
    }
  }, [sessionKey]);

  // If all pending hosts are resolved, return to collapsed state so future
  // discoveries never auto-expand.
  useEffect(() => {
    if (pendingGroups.length === 0 && open) {
      setOpen(false);
    }
  }, [open, pendingGroups.length]);

  const isOpen = open && pendingGroups.length > 0;

  // Close on outside click or Escape key (restoring focus to trigger on Escape).
  useEffect(() => {
    if (!isOpen) return;
    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  // Preserve keyboard focus inside the popover if the focused Allow button was
  // removed immediately after granting a host while other hosts remain.
  const pendingCount = pendingGroups.length;
  useEffect(() => {
    if (!isOpen || pendingCount === 0) return;
    const popover = popoverRef.current;
    if (!popover) return;
    if (
      document.activeElement === document.body ||
      document.activeElement === null
    ) {
      const nextButton = popover.querySelector<HTMLButtonElement>(
        "button:not(:disabled)",
      );
      if (nextButton) nextButton.focus();
      else popover.focus();
    }
  }, [isOpen, pendingCount]);

  if (counts.detected === 0 && awaitingTotal === 0 && !announcement) {
    return null;
  }

  const toggleAriaLabel =
    pendingGroups.length === 1
      ? msg("hostAccessToggleLabelSingle", awaitingTotal.toLocaleString())
      : msg("hostAccessToggleLabel", [
          awaitingTotal.toLocaleString(),
          String(pendingGroups.length),
        ]);

  return (
    <section
      ref={containerRef}
      aria-label={msg("assetSummaryLabel")}
      className="relative"
    >
      <div className="flex h-7 items-center justify-between gap-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5 truncate text-muted tabular-nums">
          <span>
            {msg("counterDetected", counts.detected.toLocaleString())}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {msg("counterVerified", counts.verified.toLocaleString())}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {showRetryAll && onRetryAllUnavailable && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6 shrink-0"
              aria-label={msg("hostAccessRetry")}
              tooltip={msg("hostAccessRetry")}
              disabled={disabled}
              onClick={onRetryAllUnavailable}
            >
              <RotateCw size={12} aria-hidden="true" />
            </Button>
          )}
          {awaitingTotal > 0 && (
            <button
              ref={triggerRef}
              type="button"
              aria-expanded={isOpen}
              aria-controls={popoverId}
              aria-label={toggleAriaLabel}
              className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-amber-500/30 bg-amber-500/10 px-2 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300 dark:hover:bg-amber-400/20"
              onClick={() => setOpen((prev) => !prev)}
            >
              <ShieldAlert size={12} className="shrink-0" aria-hidden="true" />
              <span className="tabular-nums">
                {msg("counterAwaitingAccess", awaitingTotal.toLocaleString())}
              </span>
              <ChevronDown
                size={12}
                aria-hidden="true"
                className={`shrink-0 transition-transform ${isOpen ? "rotate-180" : ""}`}
              />
            </button>
          )}
        </div>
      </div>

      {announcement && (
        <p role="status" aria-live="polite" className="sr-only">
          {announcement}
        </p>
      )}

      {isOpen && (
        <section
          id={popoverId}
          ref={popoverRef}
          aria-label={msg("hostAccessTitle")}
          tabIndex={-1}
          className="absolute inset-x-0 top-full z-30 mt-1 rounded-md border border-border bg-background py-1 shadow-md focus:outline-none"
        >
          <ul
            className={`${expandedLayout ? "max-h-60" : "max-h-44"} divide-y divide-border/50 overflow-y-auto overscroll-contain`}
          >
            {pendingGroups.map((group) => {
              const busy = requestingPatterns.has(group.pattern);
              const rowTooltipId = `${popoverId}-${encodeURIComponent(group.pattern)}`;
              const allowShort = msg("hostAccessAllowShort") || "Allow";
              const countLabel = formatGroupCount(
                group.awaitingCount,
                group.imagesOnly,
              );
              const allowLabel =
                msg("hostAccessAllowHost", group.displayHost) ||
                `${allowShort} ${group.displayHost}`;
              return (
                <li
                  key={group.pattern}
                  data-host-pattern={group.pattern}
                  className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-xs"
                >
                  <Tooltip
                    id={rowTooltipId}
                    text={group.origin}
                    className="flex min-w-0 flex-1"
                  >
                    <span
                      aria-describedby={rowTooltipId}
                      title={group.origin}
                      className="min-w-0 flex-1 truncate rounded-xs font-mono text-[11px] text-foreground"
                    >
                      {group.displayHost}
                    </span>
                  </Tooltip>
                  <span
                    className="min-w-[2.5ch] shrink-0 text-right text-[11px] text-muted tabular-nums"
                    title={countLabel}
                  >
                    {group.awaitingCount.toLocaleString()}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 shrink-0 px-2 text-[11px]"
                    aria-label={`${allowLabel} (${countLabel})`}
                    disabled={disabled || busy}
                    onClick={() => onAllowHost(group.pattern)}
                  >
                    {busy ? (
                      <LoaderCircle
                        size={11}
                        className="animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      allowShort
                    )}
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </section>
  );
}

export function HeaderOverflowMenu({
  grantedCount,
  onToggleManage,
  disabled = false,
}: {
  grantedCount: number;
  onToggleManage: () => void;
  disabled?: boolean;
}) {
  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        setMenuOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        itemRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  return (
    <div ref={containerRef} className="relative">
      <Button
        ref={triggerRef}
        type="button"
        size="icon"
        variant="ghost"
        className="size-7"
        aria-label={msg("hostAccessMoreActions") || "More options"}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        tooltip={menuOpen ? "" : msg("hostAccessMoreActions") || "More options"}
        disabled={disabled}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <MoreVertical size={15} aria-hidden="true" />
      </Button>
      {menuOpen && (
        <div
          id={menuId}
          role="menu"
          aria-label={msg("hostAccessMoreActions") || "More options"}
          className="absolute top-full right-0 z-40 mt-1 min-w-44 rounded-md border border-border bg-background p-1 shadow-md"
        >
          <button
            ref={itemRef}
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            onClick={() => {
              setMenuOpen(false);
              onToggleManage();
            }}
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Shield
                size={13}
                className="shrink-0 text-muted"
                aria-hidden="true"
              />
              <span className="truncate">{msg("hostAccessManage")}</span>
            </span>
            {grantedCount > 0 && (
              <span className="shrink-0 text-[11px] text-muted tabular-nums">
                {grantedCount.toLocaleString()}
              </span>
            )}
          </button>
        </div>
      )}
    </div>
  );
}

export function ManageHostAccessPanel({
  grantedOnPage,
  allGrantedPatterns,
  revokingPatterns,
  disabled = false,
  onRevokeHost,
  onClose,
}: {
  grantedOnPage: readonly string[];
  allGrantedPatterns: readonly string[];
  revokingPatterns: ReadonlySet<string>;
  disabled?: boolean;
  onRevokeHost: (pattern: string) => void;
  onClose: () => void;
}) {
  const panelId = useId();
  const grantedOnPageSet = new Set(grantedOnPage);
  const manageablePatterns = [
    ...new Set([...grantedOnPage, ...allGrantedPatterns]),
  ].sort();

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <section
      id={panelId}
      aria-label={msg("hostAccessManage")}
      className="shrink-0 space-y-2 rounded-md border border-border bg-background p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-1.5">
        <h2 className="font-semibold text-foreground">
          {msg("hostAccessManage")}
        </h2>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-6"
          aria-label={msg("closeAssetDetail")}
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      </div>
      <p className="text-[11px] leading-snug text-muted">
        {msg("hostAccessManageNote")}
      </p>
      {manageablePatterns.length === 0 ? (
        <p className="text-[11px] text-muted">
          {msg("hostAccessNoGrantedHosts")}
        </p>
      ) : (
        <ul className="max-h-36 divide-y divide-border/50 overflow-y-auto overscroll-contain">
          {manageablePatterns.map((pattern) => {
            const label = formatHostPatternLabel(
              pattern,
              pattern.startsWith("http://"),
            );
            const onCurrentPage = grantedOnPageSet.has(pattern);
            const revoking = revokingPatterns.has(pattern);
            const tipId = `${panelId}-${encodeURIComponent(pattern)}`;
            return (
              <li
                key={pattern}
                className="flex min-w-0 items-center justify-between gap-2 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <Tooltip
                    id={tipId}
                    text={pattern}
                    className="flex min-w-0 flex-1"
                  >
                    <span
                      aria-describedby={tipId}
                      title={pattern}
                      className="min-w-0 flex-1 truncate rounded-xs font-mono text-[11px] text-foreground"
                    >
                      {label || pattern}
                    </span>
                  </Tooltip>
                  {onCurrentPage && (
                    <span className="block text-[10px] text-muted">
                      {msg("hostAccessCurrentPage")}
                    </span>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 shrink-0 px-2 text-[11px]"
                  disabled={disabled || revoking}
                  onClick={() => onRevokeHost(pattern)}
                >
                  {msg("hostAccessRevoke")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function DetailHostAccessFallback({
  hostPattern,
  acquisitionState,
  busy,
  denied,
  enabled,
  showRetry,
  onAllowHost,
  onRetry,
}: {
  hostPattern: string | null;
  acquisitionState: AcquisitionState | undefined;
  busy: boolean;
  denied: boolean;
  enabled: boolean;
  showRetry: boolean;
  onAllowHost: () => void;
  onRetry: () => void;
}) {
  if (hostPattern) {
    return (
      <div className="space-y-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || !enabled}
          onClick={onAllowHost}
        >
          {msg("popupAllowImageHost")}
        </Button>
        <p
          className="break-all font-mono text-[11px] text-muted"
          title={hostPattern}
        >
          {formatHostPatternLabel(
            hostPattern,
            hostPattern.startsWith("http://"),
          ) || hostPattern}
        </p>
        {(denied || acquisitionState === "permission_denied") && (
          <p role="status" className="text-xs text-muted">
            {msg("popupHostPermissionDenied")}
          </p>
        )}
        {acquisitionState === "permission_revoked" && (
          <p role="status" className="text-xs text-muted">
            {msg("hostAccessRevoked")}
          </p>
        )}
      </div>
    );
  }
  if (!showRetry) return null;
  return (
    <div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={!enabled}
        onClick={onRetry}
      >
        {msg("hostAccessRetry")}
      </Button>
    </div>
  );
}
