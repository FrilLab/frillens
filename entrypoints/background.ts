import {
  createQuickDetectionController,
  type DetectionAction,
  detectionOrigin,
} from "../lib/assets/quick-detection";

import { createResourceBroker } from "../lib/runtime/bridge-broker";
import { BRIDGE_MESSAGE } from "../lib/runtime/resource-bridge";
import { isQuickViewSender } from "../lib/runtime/tab-controls";

export default defineBackground(() => {
  const controller = createQuickDetectionController();
  const broker = createResourceBroker();
  chrome.runtime.onConnect.addListener(broker.connect);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (isQuickViewSender(sender) && message?.type === BRIDGE_MESSAGE) {
      void broker
        .request(message.request)
        .then(sendResponse, () => sendResponse(null));
      return true;
    }
    if (
      isQuickViewSender(sender) &&
      message?.type === "frillens-devtools-status" &&
      Number.isSafeInteger(message.tabId) &&
      message.tabId >= 0
    ) {
      sendResponse({
        connected: broker.connected(message.tabId),
        tabId: message.tabId,
      });
      return false;
    }
    // Only the extension's own Quick Mode views may change detection intent.
    if (
      !isQuickViewSender(sender) ||
      typeof message !== "object" ||
      message === null ||
      message.type !== "frillens-quick-detection" ||
      !Number.isSafeInteger(message.tabId) ||
      message.tabId < 0 ||
      !["status", "start", "stop"].includes(message.action) ||
      (message.action === "start" &&
        (typeof message.expectedOrigin !== "string" ||
          detectionOrigin(message.expectedOrigin) !== message.expectedOrigin))
    ) {
      return false;
    }
    void (async () => {
      const tab = await chrome.tabs.get(message.tabId).catch(() => undefined);
      if (!tab?.active) return false;
      if (message.action === "stop") broker.invalidate(message.tabId);
      return controller.request(
        message.tabId,
        message.action as DetectionAction,
        message.action === "start" ? message.expectedOrigin : undefined,
      );
    })().then(
      (enabled) => sendResponse({ enabled }),
      () => sendResponse({ enabled: false }),
    );
    return true;
  });

  chrome.permissions.onRemoved.addListener(() => {
    void controller.permissionsRemoved().catch(() => {});
  });

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === "loading" || change.url) broker.invalidate(tabId);
    void controller.updated(tabId, change).catch(() => {});
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    broker.invalidate(tabId);
    void controller.removed(tabId).catch(() => {});
  });
  chrome.tabs.onReplaced.addListener((_added, removed) => {
    broker.invalidate(removed);
    void controller.removed(removed).catch(() => {});
  });
});
