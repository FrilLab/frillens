import { afterEach, describe, expect, it, vi } from "vitest";
import { detectionKey } from "../lib/assets/quick-detection";
import { createResourceBroker } from "../lib/runtime/bridge-broker";
import { BRIDGE_PORT } from "../lib/runtime/resource-bridge";

describe("Full recorded-resource broker", () => {
  const scope = {
    tabId: 7,
    origin: "https://example.test",
    timeOrigin: 1700000000000,
  };
  const read = { ...scope, action: "read", url: `${scope.origin}/fixture.png` };

  function chromeSession() {
    const getTab = vi.fn(async () => ({
      active: true,
      url: `${scope.origin}/`,
    }));
    const getIntent = vi.fn(async () => ({
      [detectionKey(scope.tabId)]: scope.origin,
    }));
    vi.stubGlobal("chrome", {
      runtime: {
        id: "test-id",
        getURL: (path: string) => `chrome-extension://test-id/${path}`,
      },
      tabs: { get: getTab },
      storage: { session: { get: getIntent } },
    });
    return { getTab, getIntent };
  }

  function port(sender: chrome.runtime.MessageSender) {
    const addMessage = vi.fn<(listener: (value: unknown) => void) => void>();
    const addDisconnect = vi.fn<(listener: () => void) => void>();
    const postMessage =
      vi.fn<(value: { id: number; request: unknown }) => void>();
    const value = {
      name: BRIDGE_PORT,
      sender,
      postMessage,
      onMessage: { addListener: addMessage },
      onDisconnect: { addListener: addDisconnect },
    } as unknown as chrome.runtime.Port;
    return {
      value,
      postMessage,
      send: (value: unknown) => addMessage.mock.calls[0]?.[0](value),
      disconnect: () => addDisconnect.mock.calls[0]?.[0](),
    };
  }

  const ownDevtools = {
    id: "test-id",
    url: "chrome-extension://test-id/devtools.html",
  };

  afterEach(() => vi.unstubAllGlobals());

  it("relays a validated body only through the exact same-extension DevTools port", async () => {
    const { getTab, getIntent } = chromeSession();
    const broker = createResourceBroker();
    for (const sender of [
      { ...ownDevtools, id: "foreign" },
      { ...ownDevtools, url: "chrome-extension://test-id/sidepanel.html" },
      { ...ownDevtools, url: `${ownDevtools.url}?foreign` },
    ]) {
      const rejected = port(sender);
      broker.connect(rejected.value);
      rejected.send({ type: "hello", tabId: scope.tabId });
      expect(broker.connected(scope.tabId)).toBe(false);
    }

    const accepted = port(ownDevtools);
    broker.connect(accepted.value);
    accepted.send({ type: "hello", tabId: scope.tabId });
    const result = broker.request(read);
    await vi.waitFor(() => expect(accepted.postMessage).toHaveBeenCalledOnce());
    const request = accepted.postMessage.mock.lastCall?.[0];
    expect(request?.request).toEqual(read);
    const body = { mime: "image/png", body: "YWJj" };
    accepted.send({ type: "reply", id: request?.id, value: body });
    expect(await result).toEqual(body);
    expect(getTab).toHaveBeenCalledTimes(2);
    expect(getIntent).toHaveBeenCalledTimes(2);
  });

  it("requires active scoped intent and discards pending replies after invalidation or disconnect", async () => {
    const { getTab, getIntent } = chromeSession();
    const broker = createResourceBroker();
    const accepted = port(ownDevtools);
    broker.connect(accepted.value);
    accepted.send({ type: "hello", tabId: scope.tabId });
    getTab.mockResolvedValueOnce({ active: false, url: `${scope.origin}/` });
    getIntent.mockResolvedValueOnce({
      [detectionKey(scope.tabId)]: "https://other.test",
    });
    expect(await broker.request(read)).toBeNull();
    expect(accepted.postMessage).not.toHaveBeenCalled();

    const invalidated = broker.request(read);
    await vi.waitFor(() => expect(accepted.postMessage).toHaveBeenCalledOnce());
    broker.invalidate(scope.tabId);
    expect(await invalidated).toBeNull();
    const disconnected = broker.request(read);
    await vi.waitFor(() =>
      expect(accepted.postMessage).toHaveBeenCalledTimes(2),
    );
    accepted.disconnect();
    expect(await disconnected).toBeNull();
    expect(broker.connected(scope.tabId)).toBe(false);
  });
});
