import { provideRecordedResource } from "../../lib/assets/quick-recorded";
import { BRIDGE_PORT, parseResourceRequest } from "../../lib/runtime/resource-bridge";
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

function connectResources() {
  const port = chrome.runtime.connect({ name: BRIDGE_PORT });
  port.postMessage({ type: "hello", tabId: chrome.devtools.inspectedWindow.tabId });
  port.onMessage.addListener((value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    const message = value as Record<string, unknown>;
    if (message.type !== "request" || typeof message.id !== "number") return;
    const request = parseResourceRequest(message.request);
    if (!request) return;
    void provideRecordedResource(request).then(
      (result) => {
        try {
          port.postMessage({ type: "reply", id: message.id, value: result });
        } catch {}
      },
      () => {
        try {
          port.postMessage({ type: "reply", id: message.id, value: null });
        } catch {}
      },
    );
  });
  // Re-register when an idle MV3 worker is replaced; no heartbeat or body cache.
  port.onDisconnect.addListener(() => {
    setTimeout(connectResources, 2000);
  });
}

connectResources();
