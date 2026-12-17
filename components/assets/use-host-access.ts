import { type RefObject, useCallback, useEffect, useState } from "react";
import type { PopupSession } from "../../lib/assets/popup";
import { formatHostPatternLabel } from "../../lib/runtime/http-url";
import {
  listGrantedHostPermissions,
  requestHostPermission,
  revokeHostPermission,
} from "../../lib/runtime/quick-access";

const msg = (key: string, sub?: string | string[]) =>
  chrome.i18n.getMessage(key, sub);

export function useHostAccess({
  sessionRef,
  enabledRef,
  enabled,
}: {
  sessionRef: RefObject<PopupSession | null>;
  enabledRef: RefObject<boolean>;
  enabled: boolean;
}) {
  const [requestingPatterns, setRequestingPatterns] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [revokingPatterns, setRevokingPatterns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [allGrantedPatterns, setAllGrantedPatterns] = useState<string[]>([]);
  const [manageOpen, setManageOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const refreshGrantedList = useCallback(async () => {
    const granted = await listGrantedHostPermissions();
    setAllGrantedPatterns(granted);
    return granted;
  }, []);

  useEffect(() => {
    void refreshGrantedList();
  }, [refreshGrantedList]);

  useEffect(() => {
    if (!enabled) {
      setRequestingPatterns(new Set());
      setRevokingPatterns(new Set());
      setAnnouncement("");
    } else {
      void refreshGrantedList();
    }
  }, [enabled, refreshGrantedList]);

  useEffect(() => {
    if (manageOpen) {
      void refreshGrantedList();
    }
  }, [manageOpen, refreshGrantedList]);

  const allowHost = useCallback(
    async (
      pattern: string,
      priorityIds?: readonly number[],
      onGranted?: () => void,
    ): Promise<boolean> => {
      const instance = sessionRef.current;
      if (!instance || !enabledRef.current) return false;
      const initialScope = instance.documentScope();
      setRequestingPatterns((prev) => new Set([...prev, pattern]));
      setAnnouncement("");
      try {
        // Request directly from the initiating user gesture without preceding awaits.
        const outcome = await requestHostPermission(pattern);
        if (
          !enabledRef.current ||
          sessionRef.current !== instance ||
          instance.documentScope() !== initialScope
        ) {
          return false;
        }
        const hostLabel = formatHostPatternLabel(pattern) || pattern;
        if (outcome === "granted") {
          setRequestingPatterns((prev) => {
            if (!prev.has(pattern)) return prev;
            const next = new Set(prev);
            next.delete(pattern);
            return next;
          });
          // Immediately remove the newly granted host from pending access while
          // bounded reverification revalidates document scope and runs asynchronously.
          instance.markHostGranted(pattern);
          setAnnouncement(`${hostLabel}: ${msg("hostAccessGranted")}`);
          void refreshGrantedList();
          await instance.reverifyHost(pattern, priorityIds);
          if (
            !enabledRef.current ||
            sessionRef.current !== instance ||
            instance.documentScope() !== initialScope
          ) {
            return false;
          }
          onGranted?.();
          return true;
        }
        if (outcome === "denied") {
          instance.recordHostDenied(pattern);
          setAnnouncement(`${hostLabel}: ${msg("hostAccessDenied")}`);
        }
        return false;
      } finally {
        setRequestingPatterns((prev) => {
          if (!prev.has(pattern)) return prev;
          const next = new Set(prev);
          next.delete(pattern);
          return next;
        });
      }
    },
    [enabledRef, refreshGrantedList, sessionRef],
  );

  const retryHost = useCallback(
    async (pattern?: string, priorityIds?: readonly number[]) => {
      const instance = sessionRef.current;
      if (!instance || !enabledRef.current) return 0;
      const count = await instance.retryUnavailable(pattern, priorityIds);
      if (count > 0) {
        const label = pattern ? formatHostPatternLabel(pattern) : "";
        setAnnouncement(
          label
            ? `${label}: ${msg("hostAccessRetrying")}`
            : msg("hostAccessRetrying"),
        );
      }
      return count;
    },
    [enabledRef, sessionRef],
  );

  const revokeHost = useCallback(
    async (pattern: string) => {
      const instance = sessionRef.current;
      setRevokingPatterns((prev) => new Set([...prev, pattern]));
      try {
        const removed = await revokeHostPermission(pattern);
        if (removed) {
          if (instance && enabledRef.current) {
            await instance.syncHostPermissionsRemoved([pattern]);
          }
          const hostLabel = formatHostPatternLabel(pattern) || pattern;
          setAnnouncement(`${hostLabel}: ${msg("hostAccessRevoked")}`);
          await refreshGrantedList();
        }
        return removed;
      } finally {
        setRevokingPatterns((prev) => {
          if (!prev.has(pattern)) return prev;
          const next = new Set(prev);
          next.delete(pattern);
          return next;
        });
      }
    },
    [enabledRef, refreshGrantedList, sessionRef],
  );

  const toggleManage = useCallback(() => {
    setManageOpen((open) => {
      const next = !open;
      if (next) void refreshGrantedList();
      return next;
    });
  }, [refreshGrantedList]);

  const clearAnnouncement = useCallback(() => setAnnouncement(""), []);

  return {
    requestingPatterns,
    revokingPatterns,
    allGrantedPatterns,
    manageOpen,
    setManageOpen,
    toggleManage,
    announcement,
    clearAnnouncement,
    allowHost,
    retryHost,
    revokeHost,
    refreshGrantedList,
  };
}
