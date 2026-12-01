import {
  createQuickDetectionController,
  type DetectionAction,
} from "../lib/assets/quick-detection";

export default defineBackground(() => {
  const controller = createQuickDetectionController();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Only the extension's own popup may change detection intent.
    if (
      sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL("popup.html") ||
      typeof message !== "object" ||
      message === null ||
      message.type !== "frillens-quick-detection" ||
      !Number.isSafeInteger(message.tabId) ||
      message.tabId < 0 ||
      !["status", "start", "stop"].includes(message.action)
    ) {
      return false;
    }
    void (async () => {
      const tab = await chrome.tabs.get(message.tabId).catch(() => undefined);
      if (!tab?.active) return false;
      return controller.request(
        message.tabId,
        message.action as DetectionAction,
      );
    })().then(
      (enabled) => sendResponse({ enabled }),
      () => sendResponse({ enabled: false }),
    );
    return true;
  });

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    void controller.updated(tabId, change).catch(() => {});
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    void controller.removed(tabId).catch(() => {});
  });
  chrome.tabs.onReplaced.addListener((_added, removed) => {
    void controller.removed(removed).catch(() => {});
  });
});
