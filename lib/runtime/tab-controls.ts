import { detectionOrigin } from "../assets/quick-detection";

const DEVTOOLS_STATUS = "frillens-devtools-status";

export function isQuickViewSender(
  sender: chrome.runtime.MessageSender,
): boolean {
  return (
    sender.id === chrome.runtime.id &&
    (sender.url === chrome.runtime.getURL("popup.html") ||
      sender.url === chrome.runtime.getURL("sidepanel.html"))
  );
}

export function devtoolsShortcut(os: string): string | null {
  if (os === "mac") return "⌘ + ⌥ + I";
  if (["win", "linux", "cros"].includes(os)) return "Ctrl + Shift + I";
  return null;
}

export function openQuickSidePanel(windowId: number): Promise<void> {
  if (
    !Number.isSafeInteger(windowId) ||
    windowId < 0 ||
    typeof chrome.sidePanel?.open !== "function"
  ) {
    return Promise.reject(new Error("unavailable"));
  }
  return chrome.sidePanel.open({ windowId });
}

// Only our own Quick Mode views may query the inspected tab identity.
export function devtoolsStatusReply(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  tabId: number,
): { connected: true; tabId: number } | undefined {
  if (
    !isQuickViewSender(sender) ||
    typeof message !== "object" ||
    message === null ||
    !("type" in message) ||
    message.type !== DEVTOOLS_STATUS ||
    !("tabId" in message) ||
    message.tabId !== tabId
  ) {
    return undefined;
  }
  return { connected: true, tabId };
}

export async function queryDevtoolsStatus(tabId: number): Promise<boolean> {
  try {
    const response: unknown = await chrome.runtime.sendMessage({
      type: DEVTOOLS_STATUS,
      tabId,
    });
    return (
      typeof response === "object" &&
      response !== null &&
      "connected" in response &&
      response.connected === true &&
      "tabId" in response &&
      response.tabId === tabId
    );
  } catch {
    return false;
  }
}

// Revalidate the active tab at the time of the explicit user action.
export async function reloadCurrentTab(
  tabId: number,
  bypassCache: boolean,
): Promise<boolean> {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (tab?.id !== tabId || !detectionOrigin(tab.url)) return false;
  await chrome.tabs.reload(tabId, { bypassCache });
  return true;
}
