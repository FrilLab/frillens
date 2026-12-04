import { isQuickViewSender } from "./tab-controls";

export const DEVTOOLS_STATUS = "frillens-devtools-status";

export function devtoolsShortcut(os: string): string | null {
  if (os === "mac") return "⌘ + ⌥ + I";
  if (["win", "linux", "cros"].includes(os)) return "Ctrl + Shift + I";
  return null;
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
