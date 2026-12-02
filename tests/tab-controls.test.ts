import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  devtoolsShortcut,
  devtoolsStatusReply,
  isQuickViewSender,
  openQuickSidePanel,
  queryDevtoolsStatus,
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

  it("reloads only the selected active supported tab with the requested cache policy", async () => {
    query.mockResolvedValue([{ id: 7, url: "https://example.test/" }]);
    expect(await reloadCurrentTab(7, false)).toBe(true);
    expect(await reloadCurrentTab(7, true)).toBe(true);
    expect(reload.mock.calls).toEqual([
      [7, { bypassCache: false }],
      [7, { bypassCache: true }],
    ]);
  });

  it("does not reload another tab or a restricted page", async () => {
    query.mockResolvedValueOnce([{ id: 8, url: "https://example.test/" }]);
    query.mockResolvedValueOnce([{ id: 7, url: "chrome://settings/" }]);
    query.mockResolvedValueOnce([]);
    expect(await reloadCurrentTab(7, true)).toBe(false);
    expect(await reloadCurrentTab(7, true)).toBe(false);
    expect(await reloadCurrentTab(7, true)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("answers only the own popup and matching inspected tab", () => {
    const request = { type: "frillens-devtools-status", tabId: 7 };
    expect(devtoolsStatusReply(request, sender, 7)).toEqual({
      connected: true,
      tabId: 7,
    });
    expect(devtoolsStatusReply(request, sender, 8)).toBeUndefined();
    expect(
      devtoolsStatusReply(request, { ...sender, id: "other" }, 7),
    ).toBeUndefined();
    expect(
      devtoolsStatusReply(
        request,
        { ...sender, url: "https://example.test/" },
        7,
      ),
    ).toBeUndefined();
    expect(devtoolsStatusReply(null, sender, 7)).toBeUndefined();
  });

  it("reports connection only when a matching DevTools page responds", async () => {
    sendMessage.mockResolvedValueOnce({ connected: true, tabId: 7 });
    sendMessage.mockResolvedValueOnce({ connected: true, tabId: 8 });
    sendMessage.mockResolvedValueOnce(undefined);
    sendMessage.mockRejectedValueOnce(new Error("No receiver"));
    expect(await queryDevtoolsStatus(7)).toBe(true);
    expect(await queryDevtoolsStatus(7)).toBe(false);
    expect(await queryDevtoolsStatus(7)).toBe(false);
    expect(await queryDevtoolsStatus(7)).toBe(false);
    expect(sendMessage).toHaveBeenCalledWith({
      type: "frillens-devtools-status",
      tabId: 7,
    });
  });

  it("shows only the platform-specific DevTools shortcut", () => {
    expect(devtoolsShortcut("mac")).toBe("⌘ + ⌥ + I");
    for (const os of ["win", "linux", "cros"]) {
      expect(devtoolsShortcut(os)).toBe("Ctrl + Shift + I");
    }
    expect(devtoolsShortcut("android")).toBeNull();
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
    expect(isQuickViewSender({ ...sender, url: undefined })).toBe(false);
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
