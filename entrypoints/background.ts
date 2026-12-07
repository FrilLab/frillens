import { startRecordedResourceBroker } from "#profile-background";
import { clearQuickBinaryDetails } from "../lib/assets/quick-binary-details";
import {
  createQuickDetectionController,
  type DetectionAction,
  detectionOrigin,
} from "../lib/assets/quick-detection";
import { clearQuickDownloads } from "../lib/assets/quick-download-state";
import {
  createOperationCoordinator,
  OPERATION_MESSAGE_TYPE,
} from "../lib/runtime/operation-coordinator";
import { setQuickActionIcon } from "../lib/runtime/quick-action-icon";
import { createQuickHandoffController } from "../lib/runtime/quick-handoff";
import { QUICK_HANDOFF } from "../lib/runtime/quick-operation";
import { isQuickViewSender } from "../lib/runtime/tab-controls";
import { cleanupTemporaryMediaStore } from "../lib/video/storage/temporary-media-store";

export default defineBackground(() => {
  const controller = createQuickDetectionController(setQuickActionIcon);
  void setQuickActionIcon();
  const invalidateRecordedResources = startRecordedResourceBroker?.();
  const handoff = createQuickHandoffController();
  const operations = createOperationCoordinator();
  void operations.hydrateAndReconcile().catch(() => {});
  void cleanupTemporaryMediaStore().catch(() => {});

  async function clearQuickRecords(tabId: number) {
    await Promise.all([
      handoff.clear(tabId),
      clearQuickBinaryDetails(tabId),
      clearQuickDownloads(tabId),
    ]);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (isQuickViewSender(sender) && message?.type === OPERATION_MESSAGE_TYPE) {
      const response =
        message.action === "list"
          ? operations.list()
          : message.action === "upsert"
            ? operations.upsert(message.operation)
            : message.action === "attach-browser-download" &&
                typeof message.operationId === "string" &&
                typeof message.browserDownloadId === "number"
              ? operations.attachBrowserDownload(
                  message.operationId,
                  message.browserDownloadId,
                )
              : message.action === "cancel" &&
                  typeof message.operationId === "string"
                ? operations.cancel(message.operationId)
                : message.action === "open-file" &&
                    typeof message.operationId === "string"
                  ? operations.openFile(message.operationId)
                  : message.action === "show-in-folder" &&
                      typeof message.operationId === "string"
                    ? operations.showInFolder(message.operationId)
                    : message.action === "clear-completed"
                      ? operations.clearCompleted()
                      : Promise.resolve(null);
      void response.then(sendResponse, () => sendResponse(null));
      return true;
    }
    if (isQuickViewSender(sender) && message?.type === QUICK_HANDOFF) {
      const panel = sender.url === chrome.runtime.getURL("sidepanel.html");
      const response =
        panel && message.action === "consume"
          ? handoff.consume(message.scope)
          : !panel && message.action === "offer"
            ? handoff.offer(message.intent)
            : !panel && message.action === "cancel"
              ? handoff.cancel(message.tabId, message.nonce)
              : Promise.resolve(null);
      void response.then(sendResponse, () => sendResponse(null));
      return true;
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
      if (message.action === "stop") {
        invalidateRecordedResources?.(message.tabId);
        void clearQuickRecords(message.tabId).catch(() => {});
      }
      return controller.request(
        message.tabId,
        message.action as DetectionAction,
        message.action === "start" ? message.expectedOrigin : undefined,
        message.action === "start" ? message.requestedMask : undefined,
      );
    })().then(
      (enabled) => sendResponse({ enabled }),
      () => sendResponse({ enabled: false }),
    );
    return true;
  });

  chrome.permissions.onRemoved.addListener(() => {
    void controller.permissionsRemoved().catch(() => {});
    void chrome.tabs
      .query({})
      .then((tabs) =>
        Promise.all(
          tabs.flatMap((tab) =>
            tab.id === undefined ? [] : [clearQuickRecords(tab.id)],
          ),
        ),
      )
      .catch(() => {});
  });

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === "loading" || change.url) {
      invalidateRecordedResources?.(tabId);
      void clearQuickRecords(tabId).catch(() => {});
    }
    void controller.updated(tabId, change).catch(() => {});
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    invalidateRecordedResources?.(tabId);
    void clearQuickRecords(tabId).catch(() => {});
    void controller.removed(tabId).catch(() => {});
  });
  chrome.tabs.onReplaced.addListener((_added, removed) => {
    invalidateRecordedResources?.(removed);
    void clearQuickRecords(removed).catch(() => {});
    void controller.removed(removed).catch(() => {});
  });
});
