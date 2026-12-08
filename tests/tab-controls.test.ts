import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isQuickViewSender,
  openQuickSidePanel,
  reloadCurrentTab,
} from "../lib/runtime/tab-controls";

describe("popup tab controls", () => {
  const query = vi.fn();
  const reload = vi.fn();
  const sendMessage = vi.fn();
  const sender = {
    id: "frillens-test",
    url: "chrome-extension://frillens-test/popup.html",
  };

  beforeEach(() => {
    query.mockReset();
    reload.mockReset();
    sendMessage.mockReset();
    vi.stubGlobal("chrome", {
      tabs: { query, reload },
      runtime: {
        id: sender.id,
        getURL: (path: string) => `chrome-extension://frillens-test/${path}`,
        sendMessage,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reloads only the selected active supported tab without cache", async () => {
    query.mockResolvedValue([{ id: 7, url: "https://example.test/" }]);
    expect(await reloadCurrentTab(7)).toBe(true);
    expect(reload.mock.calls).toEqual([[7, { bypassCache: true }]]);
  });

  it("does not reload another tab or a restricted page", async () => {
    query.mockResolvedValueOnce([{ id: 8, url: "https://example.test/" }]);
    query.mockResolvedValueOnce([{ id: 7, url: "chrome://settings/" }]);
    query.mockResolvedValueOnce([]);
    expect(await reloadCurrentTab(7)).toBe(false);
    expect(await reloadCurrentTab(7)).toBe(false);
    expect(await reloadCurrentTab(7)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });




  it("accepts only the own popup or side panel for Quick Mode messages", () => {
    const sidePanel = {
      ...sender,
      url: "chrome-extension://frillens-test/sidepanel.html",
    };
    expect(isQuickViewSender(sender)).toBe(true);
    expect(isQuickViewSender(sidePanel)).toBe(true);
    expect(isQuickViewSender({ ...sidePanel, id: "other" })).toBe(false);
    expect(
      isQuickViewSender({
        ...sender,
        url: "chrome-extension://frillens-test/sidepanel.html?other",
      }),
    ).toBe(false);
    expect(isQuickViewSender({ id: sender.id })).toBe(false);
  });

  it("opens the global side panel in the selected browser window", async () => {
    const open = vi.fn(async () => {});
    Object.assign(chrome, { sidePanel: { open } });
    await openQuickSidePanel(12);
    expect(open).toHaveBeenCalledWith({ windowId: 12 });
    await expect(openQuickSidePanel(-1)).rejects.toThrow("unavailable");
    expect(open).toHaveBeenCalledTimes(1);
  });
});
