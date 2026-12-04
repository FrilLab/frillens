import { detectionKey } from "../assets/quick-detection";
import { httpUrl } from "./http-url";
import {
  BRIDGE_PORT,
  parseResourceBody,
  parseResourceRequest,
} from "./resource-bridge";
import { parseResourceMetadataList } from "./resource-metadata";

export function createResourceBroker() {
  const ports = new Map<number, chrome.runtime.Port>();
  const pending = new Map<
    number,
    {
      port: chrome.runtime.Port;
      media: boolean;
      finish: (value: unknown) => void;
    }
  >();
  let sequence = 0;

  function connect(port: chrome.runtime.Port) {
    if (
      port.name !== BRIDGE_PORT ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url !== chrome.runtime.getURL("devtools.html")
    ) {
      return;
    }
    let tabId: number | undefined;
    port.onMessage.addListener((value: unknown) => {
      if (typeof value !== "object" || value === null) return;
      const message = value as Record<string, unknown>;
      if (
        message.type === "hello" &&
        tabId === undefined &&
        typeof message.tabId === "number" &&
        Number.isSafeInteger(message.tabId) &&
        message.tabId >= 0
      ) {
        tabId = message.tabId;
        ports.set(tabId, port);
      } else if (message.type === "reply" && typeof message.id === "number") {
        const job = pending.get(message.id);
        if (job?.port === port) job.finish(message.value);
      }
    });
    port.onDisconnect.addListener(() => {
      if (tabId !== undefined && ports.get(tabId) === port) ports.delete(tabId);
      for (const job of pending.values()) {
        if (job.port === port) job.finish(null);
      }
    });
  }

  async function request(value: unknown): Promise<unknown> {
    const parsed = parseResourceRequest(value);
    if (!parsed || pending.size >= 4) return null;
    const port = ports.get(parsed.tabId);
    if (!port) return null;
    const tab = await chrome.tabs.get(parsed.tabId).catch(() => undefined);
    const key = detectionKey(parsed.tabId);
    const intent = await chrome.storage.session.get(key);
    if (
      !tab?.active ||
      !tab.url ||
      httpUrl(tab.url)?.origin !== parsed.origin ||
      intent[key] !== parsed.origin ||
      ports.get(parsed.tabId) !== port ||
      pending.size >= 4 ||
      (parsed.media && [...pending.values()].some((job) => job.media))
    ) {
      return null;
    }
    const response = await new Promise<unknown>((resolve) => {
      const id = ++sequence;
      const finish = (result: unknown) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 28000);
      pending.set(id, { port, media: parsed.media === true, finish });
      try {
        port.postMessage({ type: "request", id, request: parsed });
      } catch {
        finish(null);
      }
    });
    const current = await chrome.tabs.get(parsed.tabId).catch(() => undefined);
    const saved = await chrome.storage.session.get(key);
    if (
      !current?.active ||
      !current.url ||
      httpUrl(current.url)?.origin !== parsed.origin ||
      saved[key] !== parsed.origin ||
      ports.get(parsed.tabId) !== port
    ) {
      return null;
    }
    return parsed.action === "list"
      ? parseResourceMetadataList(response)
      : parseResourceBody(
          response,
          parsed.media === true,
          parsed.font === true,
        );
  }

  function invalidate(tabId: number) {
    const port = ports.get(tabId);
    for (const job of pending.values()) {
      if (job.port === port) job.finish(null);
    }
  }

  return {
    connect,
    request,
    invalidate,
    connected: (tabId: number) => ports.has(tabId),
  };
}
