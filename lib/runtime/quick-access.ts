import { detectionOrigin } from "../assets/quick-detection";
import { isExactHostPermissionPattern } from "./http-url";

export type QuickTabAccess = "available" | "permission" | "unsupported";
export type HostPermissionRequestOutcome = "granted" | "denied" | "invalid";

export function quickTabAccess(
  tab: Pick<chrome.tabs.Tab, "id" | "url"> | undefined,
): QuickTabAccess {
  if (tab?.id === undefined) return "unsupported";
  if (!tab.url) return "permission";
  return detectionOrigin(tab.url) ? "available" : "unsupported";
}

type ActivationResult =
  | { status: "ready"; origin: string }
  | { status: "toolbar_required" | "unavailable" | "stale" };

export async function authorizeQuickTab(
  tabId: number,
  windowId: number,
  access: QuickTabAccess,
  expectedOrigin: string | null,
  isCurrent: () => boolean,
): Promise<ActivationResult> {
  if (!isCurrent()) return { status: "stale" };
  if (access === "unsupported") return { status: "unavailable" };
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!isCurrent() || tab?.id !== tabId || tab.windowId !== windowId) {
    return { status: "stale" };
  }
  // A hidden URL cannot identify a narrow host grant. Never escalate to all sites.
  if (!tab.url) return { status: "toolbar_required" };
  const origin = detectionOrigin(tab.url);
  if (!origin) return { status: "unavailable" };
  if (expectedOrigin && origin !== expectedOrigin) {
    return { status: "stale" };
  }
  return { status: "ready", origin };
}

/**
 * Request an exact-origin optional host permission directly from a user gesture.
 * Performs no asynchronous work before calling `chrome.permissions.request`.
 */
export function requestHostPermission(
  pattern: string,
): Promise<HostPermissionRequestOutcome> {
  if (
    !isExactHostPermissionPattern(pattern) ||
    typeof chrome.permissions?.request !== "function"
  ) {
    return Promise.resolve("invalid");
  }
  try {
    return Promise.resolve(
      chrome.permissions.request({ origins: [pattern] }),
    ).then(
      (granted) => (granted ? "granted" : "denied"),
      () => "denied",
    );
  } catch {
    return Promise.resolve("denied");
  }
}

export async function revokeHostPermission(pattern: string): Promise<boolean> {
  if (
    !isExactHostPermissionPattern(pattern) ||
    typeof chrome.permissions?.remove !== "function"
  ) {
    return false;
  }
  try {
    return Boolean(await chrome.permissions.remove({ origins: [pattern] }));
  } catch {
    return false;
  }
}

/** Return exact optional HTTP(S) host patterns currently granted in Chrome. */
export async function listGrantedHostPermissions(
  candidatePatterns?: readonly string[],
): Promise<string[]> {
  if (typeof chrome.permissions?.getAll === "function") {
    try {
      const all = await chrome.permissions.getAll();
      const granted = new Set<string>();
      for (const origin of all.origins ?? []) {
        if (isExactHostPermissionPattern(origin)) granted.add(origin);
      }
      if (!candidatePatterns) return [...granted].sort();
      const unique = new Set<string>();
      for (const pattern of candidatePatterns) {
        if (!isExactHostPermissionPattern(pattern)) continue;
        if (granted.has(pattern)) {
          unique.add(pattern);
        } else if (
          typeof chrome.permissions?.contains === "function" &&
          (await chrome.permissions
            .contains({ origins: [pattern] })
            .catch(() => false))
        ) {
          unique.add(pattern);
        }
      }
      return [...unique].sort();
    } catch {
      // Fall through to per-pattern contains check when getAll is unavailable.
    }
  }
  if (
    !candidatePatterns?.length ||
    typeof chrome.permissions?.contains !== "function"
  ) {
    return [];
  }
  const unique = [
    ...new Set(candidatePatterns.filter(isExactHostPermissionPattern)),
  ];
  const checked = await Promise.all(
    unique.map(async (pattern) =>
      (await chrome.permissions
        .contains({ origins: [pattern] })
        .catch(() => false))
        ? pattern
        : null,
    ),
  );
  return checked.filter((value): value is string => value !== null).sort();
}
