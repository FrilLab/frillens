import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeQuickTab, quickTabAccess } from "../lib/runtime/quick-access";

describe("Quick Mode activation access", () => {
  const request = vi.fn();
  const query = vi.fn();
  const tab = { id: 7, windowId: 2, url: "https://example.test/" };

  beforeEach(() => {
    request.mockReset();
    query.mockReset();
    request.mockResolvedValue(true);
    query.mockResolvedValue([tab]);
    vi.stubGlobal("chrome", { permissions: { request }, tabs: { query } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("distinguishes hidden URLs from known unsupported pages", () => {
    expect(quickTabAccess({ id: 7 })).toBe("permission");
    expect(quickTabAccess(tab)).toBe("available");
    expect(quickTabAccess({ id: 7, url: "chrome://settings/" })).toBe(
      "unsupported",
    );
    expect(quickTabAccess(undefined)).toBe("unsupported");
  });

  it("uses the existing tab grant without requesting more permissions", async () => {
    expect(
      await authorizeQuickTab(
        7,
        2,
        "available",
        "https://example.test",
        () => true,
      ),
    ).toEqual({ status: "ready", origin: "https://example.test" });
    expect(request).not.toHaveBeenCalled();
  });

  it("never requests all-sites access when the tab URL is hidden", async () => {
    query.mockResolvedValueOnce([{ id: 7, windowId: 2 }]);
    expect(
      await authorizeQuickTab(7, 2, "permission", null, () => true),
    ).toEqual({ status: "toolbar_required" });
    expect(request).not.toHaveBeenCalled();
  });

  it("reuses an existing grant if access changes before activation", async () => {
    expect(
      await authorizeQuickTab(7, 2, "permission", null, () => true),
    ).toEqual({ status: "ready", origin: "https://example.test" });
    expect(request).not.toHaveBeenCalled();
  });

  it("does not activate after switching tabs or losing the current operation", async () => {
    query.mockResolvedValueOnce([{ ...tab, id: 8 }]);
    expect(
      await authorizeQuickTab(7, 2, "permission", null, () => true),
    ).toEqual({ status: "stale" });
    let current = true;
    query.mockImplementationOnce(async () => {
      current = false;
      return [tab];
    });
    expect(
      await authorizeQuickTab(7, 2, "permission", null, () => current),
    ).toEqual({ status: "stale" });
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses known restricted pages and changed origins", async () => {
    expect(
      await authorizeQuickTab(7, 2, "unsupported", null, () => true),
    ).toEqual({ status: "unavailable" });
    expect(request).not.toHaveBeenCalled();
    expect(
      await authorizeQuickTab(
        7,
        2,
        "available",
        "https://other.test",
        () => true,
      ),
    ).toEqual({ status: "stale" });
  });
});
