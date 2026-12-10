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
