import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GlobeLock,
  LoaderCircle,
  RotateCw,
  Shield,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { formatHostPatternLabel } from "../../lib/runtime/http-url";
import type {
  AcquisitionState,
  AssetSummaryCounts,
  HostAccessGroup,
} from "../../types/asset";
import { Button } from "../ui/button";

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

function statusLabelKey(group: HostAccessGroup): string {
  switch (group.status) {
    case "permission_required":
      return "hostAccessAwaitingVerification";
    case "requesting":
    case "retrying":
      return "hostAccessRetrying";
    case "granted":
      return "hostAccessGranted";
    case "denied":
      return "hostAccessDenied";
    case "revoked":
      return "hostAccessRevoked";
    case "unavailable":
      return "hostAccessUnavailable";
  }
}

export function AssetSummaryStrip({
  counts,
  grantedCount,
  manageOpen,
  onToggleManage,
  onRetryAllUnavailable,
  showRetryAll = false,
  disabled = false,
}: {
  counts: AssetSummaryCounts;
  grantedCount: number;
  manageOpen: boolean;
  onToggleManage: () => void;
  onRetryAllUnavailable?: () => void;
  showRetryAll?: boolean;
  disabled?: boolean;
}) {
  if (counts.detected === 0 && grantedCount === 0 && !manageOpen) return null;
  return (
    <section
      aria-label={msg("assetSummaryLabel")}
      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] text-muted"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
        <span>{msg("counterDetected", counts.detected.toLocaleString())}</span>
        <span aria-hidden="true">·</span>
        <span>{msg("counterVerified", counts.verified.toLocaleString())}</span>
        {counts.awaitingAccess > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-amber-700 dark:text-amber-400">
              {msg(
                "counterAwaitingAccess",
                counts.awaitingAccess.toLocaleString(),
              )}
            </span>
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {showRetryAll && onRetryAllUnavailable && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-5 px-1.5 text-[11px]"
            disabled={disabled}
            onClick={onRetryAllUnavailable}
          >
            <RotateCw size={11} aria-hidden="true" />
            {msg("hostAccessRetry")}
          </Button>
        )}
        {(grantedCount > 0 || manageOpen) && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-5 px-1.5 text-[11px]"
            aria-expanded={manageOpen}
            disabled={disabled}
            onClick={onToggleManage}
          >
            <Shield size={11} aria-hidden="true" />
            {msg("hostAccessManage")}
            {grantedCount > 0 ? ` (${grantedCount})` : ""}
          </Button>
        )}
      </div>
    </section>
  );
}

export function HostAccessPanel({
  groups,
  requestingPatterns,
  revokingPatterns,
  grantedOnPage,
  allGrantedPatterns,
  manageOpen,
  announcement,
  expandedLayout = false,
  disabled = false,
  onAllowHost,
  onRetryHost,
  onRevokeHost,
  onToggleManage,
}: {
  groups: readonly HostAccessGroup[];
  requestingPatterns: ReadonlySet<string>;
  revokingPatterns: ReadonlySet<string>;
  grantedOnPage: readonly string[];
  allGrantedPatterns: readonly string[];
  manageOpen: boolean;
  announcement: string;
  expandedLayout?: boolean;
  disabled?: boolean;
  onAllowHost: (pattern: string) => void;
  onRetryHost: (pattern: string) => void;
  onRevokeHost: (pattern: string) => void;
  onToggleManage: () => void;
}) {
  const listId = useId();
  const manageId = useId();

  const mergedGroups = groups.map((group) =>
    requestingPatterns.has(group.pattern)
      ? { ...group, status: "requesting" as const }
      : group,
  );
  const actionableGroups = mergedGroups.filter(
    (group) =>
      group.status === "permission_required" ||
      group.status === "requesting" ||
      group.status === "retrying" ||
      group.status === "denied" ||
      group.status === "revoked" ||
      (group.status === "unavailable" && group.unavailableCount > 0),
  );
  const awaitingTotal = actionableGroups.reduce(
    (sum, group) =>
      group.status === "unavailable" ? sum : sum + group.awaitingCount,
    0,
  );
  const hasPermissionCandidates = actionableGroups.some(
    (group) =>
      group.status === "permission_required" ||
      group.status === "revoked" ||
      group.status === "denied",
  );
  const imagesOnlySummary = actionableGroups.every(
    (group) => group.status === "unavailable" || group.imagesOnly,
  );
  const [collapsed, setCollapsed] = useState(false);

  // Auto-expand when fresh permission candidates arrive after being empty.
  useEffect(() => {
    if (actionableGroups.length === 0) setCollapsed(false);
  }, [actionableGroups.length]);

  const grantedOnPageSet = new Set(grantedOnPage);
  const manageablePatterns = [
    ...new Set([...grantedOnPage, ...allGrantedPatterns]),
  ].sort();

  const visible = actionableGroups.length > 0 || manageOpen;
  if (!visible && !announcement) return null;

  return (
    <section
      aria-label={msg("hostAccessRequiredTitle")}
      className={
        visible
          ? "space-y-2 rounded-md border border-border bg-accent/40 p-2 text-xs"
          : ""
      }
    >
      {announcement && (
        <p
          role="status"
          aria-live="polite"
          className={visible ? "text-[11px] text-muted" : "sr-only"}
        >
          {announcement}
        </p>
      )}

      {actionableGroups.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-start gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={!collapsed}
              aria-controls={listId}
              onClick={() => setCollapsed((prev) => !prev)}
            >
              <span className="mt-0.5 shrink-0 text-muted">
                {collapsed ? (
                  <ChevronRight size={13} aria-hidden="true" />
                ) : (
                  <ChevronDown size={13} aria-hidden="true" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <GlobeLock
                    size={13}
                    className="shrink-0 text-amber-600 dark:text-amber-400"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {hasPermissionCandidates
                      ? msg("hostAccessRequiredTitle")
                      : msg("hostAccessTitle")}
                  </span>
                </span>
                {awaitingTotal > 0 && (
                  <span className="mt-0.5 block text-[11px] text-muted tabular-nums">
                    {imagesOnlySummary
                      ? awaitingTotal === 1
                        ? msg("hostAccessAwaitingSummarySingle")
                        : msg(
                            "hostAccessAwaitingSummary",
                            awaitingTotal.toLocaleString(),
                          )
                      : awaitingTotal === 1
                        ? msg("hostAccessAwaitingAssetsSingle")
                        : msg(
                            "hostAccessAwaitingAssets",
                            awaitingTotal.toLocaleString(),
                          )}
                  </span>
                )}
              </span>
            </button>
          </div>

          {!collapsed && (
            <ul
              id={listId}
              className={`space-y-1 ${expandedLayout ? "max-h-48" : "max-h-36"} overflow-y-auto pr-0.5`}
            >
              {actionableGroups.map((group) => {
                const count =
                  group.status === "unavailable"
                    ? group.unavailableCount
                    : Math.max(group.awaitingCount, group.verifyingCount);
                const busy =
                  group.status === "requesting" || group.status === "retrying";
                const showAllow =
                  group.status === "permission_required" ||
                  group.status === "revoked" ||
                  group.status === "denied";
                const showRetry =
                  group.status === "unavailable" &&
                  group.permissionGranted &&
                  group.unavailableCount > 0;
                return (
                  <li
                    key={group.pattern}
                    className="flex min-w-0 items-center justify-between gap-2 rounded-sm border border-border/70 bg-background px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="truncate font-mono text-[11px] font-medium text-foreground"
                          title={group.origin}
                        >
                          {group.displayHost}
                        </span>
                        {count > 0 && (
                          <span className="shrink-0 text-[11px] text-muted tabular-nums">
                            {formatGroupCount(count, group.imagesOnly)}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[11px] text-muted">
                        {group.status === "granted" && (
                          <CheckCircle2
                            size={11}
                            className="mr-1 inline text-green-600 dark:text-green-400"
                            aria-hidden="true"
                          />
                        )}
                        {msg(statusLabelKey(group))}
                      </p>
                    </div>
                    <div className="shrink-0">
                      {showAllow && (
                        <Button
                          type="button"
                          size="sm"
                          variant={
                            group.status === "denied" ? "outline" : "default"
                          }
                          className="h-6 px-2 text-[11px]"
                          disabled={disabled || busy}
                          onClick={() => onAllowHost(group.pattern)}
                        >
                          {msg("hostAccessAllow")}
                        </Button>
                      )}
                      {busy && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px]"
                          disabled
                        >
                          <LoaderCircle
                            size={11}
                            className="animate-spin"
                            aria-hidden="true"
                          />
                          {msg("hostAccessRetrying")}
                        </Button>
                      )}
                      {showRetry && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px]"
                          disabled={disabled}
                          onClick={() => onRetryHost(group.pattern)}
                        >
                          <RotateCw size={11} aria-hidden="true" />
                          {msg("hostAccessRetry")}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {manageOpen && (
        <div
          id={manageId}
          className={`space-y-1.5 ${actionableGroups.length > 0 ? "border-t border-border pt-2" : ""}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {msg("hostAccessManage")}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-5 px-1.5 text-[11px]"
              onClick={onToggleManage}
            >
              {msg("closeAssetDetail")}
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
            <ul className="max-h-32 space-y-1 overflow-y-auto pr-0.5">
              {manageablePatterns.map((pattern) => {
                const label = formatHostPatternLabel(
                  pattern,
                  pattern.startsWith("http://"),
                );
                const onCurrentPage = grantedOnPageSet.has(pattern);
                const revoking = revokingPatterns.has(pattern);
                return (
                  <li
                    key={pattern}
                    className="flex min-w-0 items-center justify-between gap-2 rounded-sm border border-border/70 bg-background px-2 py-1"
                  >
                    <div className="min-w-0 flex-1">
                      <span
                        className="block truncate font-mono text-[11px] text-foreground"
                        title={pattern}
                      >
                        {label || pattern}
                      </span>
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
        </div>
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
