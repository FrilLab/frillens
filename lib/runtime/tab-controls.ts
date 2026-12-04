import { detectionOrigin } from "../assets/quick-detection";

export function isQuickViewSender(
  sender: chrome.runtime.MessageSender,
): boolean {
  return (
    sender.id === chrome.runtime.id &&
    (sender.url === chrome.runtime.getURL("popup.html") ||
      sender.url === chrome.runtime.getURL("sidepanel.html"))
  );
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

// Revalidate the active tab at the time of the explicit user action.
export async function reloadCurrentTab(tabId: number): Promise<boolean> {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (tab?.id !== tabId || !detectionOrigin(tab.url)) return false;
  await chrome.tabs.reload(tabId, { bypassCache: true });
  return true;
}
