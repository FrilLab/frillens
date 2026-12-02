import { devtoolsStatusReply } from "../../lib/runtime/tab-controls";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const reply = devtoolsStatusReply(
    message,
    sender,
    chrome.devtools.inspectedWindow.tabId,
  );
  if (reply) sendResponse(reply);
  return false;
});

chrome.devtools.panels.create(
  chrome.i18n.getMessage("extensionName"),
  "icon/16.png",
  "panel.html",
);
