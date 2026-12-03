import { detectionOrigin } from "../assets/quick-detection";

export type QuickTabAccess = "available" | "permission" | "unsupported";

export function quickTabAccess(
  tab: Pick<chrome.tabs.Tab, "id" | "url"> | undefined,
): QuickTabAccess {
  if (tab?.id === undefined) return "unsupported";
  if (!tab.url) return "permission";
  return detectionOrigin(tab.url) ? "available" : "unsupported";
}

type ActivationResult =
  | { status: "ready"; origin: string }
  | { status: "denied" | "unavailable" | "stale" };

export async function authorizeQuickTab(
  tabId: number,
  windowId: number,
  access: QuickTabAccess,
  expectedOrigin: string | null,
  isCurrent: () => boolean,
): Promise<ActivationResult> {
  if (!isCurrent()) return { status: "stale" };
  if (access === "unsupported") return { status: "unavailable" };
  if (access === "permission") {
    try {
      // The URL is hidden without a host grant. Request the already declared
      // optional access directly inside the user's ON gesture, before awaiting
      // anything. Chrome reuses already granted permissions.
      const granted = await chrome.permissions.request({
        origins: ["http://*/*", "https://*/*"],
      });
      if (!isCurrent()) return { status: "stale" };
      if (!granted) return { status: "denied" };
    } catch {
      return { status: isCurrent() ? "denied" : "stale" };
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!isCurrent() || tab?.id !== tabId || tab.windowId !== windowId) {
    return { status: "stale" };
  }
  const origin = detectionOrigin(tab.url);
  if (!origin) return { status: "unavailable" };
  if (expectedOrigin && origin !== expectedOrigin) {
    return { status: "stale" };
  }
  return { status: "ready", origin };
}
