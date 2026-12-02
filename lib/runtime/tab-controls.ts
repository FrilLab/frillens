import { detectionOrigin } from "../assets/quick-detection";

const DEVTOOLS_STATUS = "frillens-devtools-status";

// Only our own popup may query the DevTools page's inspected tab identity.
export function devtoolsStatusReply(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  tabId: number,
): { connected: true; tabId: number } | undefined {
  if (
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL("popup.html") ||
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
