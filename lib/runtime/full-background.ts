import type { StartRecordedResourceBroker } from "../../types/recorded-resource";
import { createResourceBroker } from "./bridge-broker";
import { DEVTOOLS_STATUS } from "./devtools-controls";
import { BRIDGE_MESSAGE } from "./resource-bridge";
import { isQuickViewSender } from "./tab-controls";

export const startRecordedResourceBroker: StartRecordedResourceBroker = () => {
  const broker = createResourceBroker();
  chrome.runtime.onConnect.addListener(broker.connect);
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isQuickViewSender(sender)) return false;
    if (message?.type === BRIDGE_MESSAGE) {
      void broker
        .request(message.request)
        .then(sendResponse, () => sendResponse(null));
      return true;
    }
    if (
      message?.type === DEVTOOLS_STATUS &&
      Number.isSafeInteger(message.tabId) &&
      message.tabId >= 0
    ) {
      sendResponse({
        connected: broker.connected(message.tabId),
        tabId: message.tabId,
      });
    }
    return false;
  });
  return broker.invalidate;
};
