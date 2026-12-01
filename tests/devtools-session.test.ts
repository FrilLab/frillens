import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInspectionSession } from "../lib/assets/devtools";
import type { Asset } from "../types/asset";

describe("DevTools asset inspection session", () => {
  const reqListeners = new Set<(entry: unknown) => void>();
  const navListeners = new Set<() => void>();
  let evalMock: ReturnType<typeof vi.fn>;
  let harMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    evalMock = vi.fn();
    harMock = vi.fn();
    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: { eval: evalMock },
        network: {
          getHAR: harMock,
          onRequestFinished: {
            addListener: (fn: (entry: unknown) => void) => reqListeners.add(fn),
            removeListener: (fn: (entry: unknown) => void) =>
              reqListeners.delete(fn),
          },
          onNavigated: {
            addListener: (fn: () => void) => navListeners.add(fn),
            removeListener: (fn: () => void) => navListeners.delete(fn),
          },
        },
      },
    });
  });

  afterEach(() => {
    reqListeners.clear();
    navListeners.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("filters preserved HAR entries by timeOrigin and deduplicates DOM/network assets", () => {
    const timeOrigin = 1_700_000_000_000.8;
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    evalMock.mockImplementation(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        if (expr.includes("timeOrigin")) {
          cb({ timeOrigin }, undefined);
        } else {
          cb(
            {
              urls: [
                {
                  url: "https://example.test/hero.png",
                  source: "dom",
                  dimensions: { width: 120, height: 60 },
                },
              ],
              svgs: [],
            },
            undefined,
          );
        }
      },
    );

    harMock.mockImplementation((cb: (log: { entries: unknown[] }) => void) => {
      cb({
        entries: [
          {
            request: { method: "GET", url: "https://example.test/stale.png" },
            response: {
              status: 200,
              content: { mimeType: "image/png", size: 68 },
            },
            startedDateTime: new Date(timeOrigin - 5000).toISOString(),
            getContent: (fn: (c: string, e: string) => void) =>
              fn(pngBase64, "base64"),
          },
          {
            request: { method: "GET", url: "https://example.test/hero.png" },
            response: {
              status: 200,
              content: { mimeType: "image/png", size: 68 },
            },
            startedDateTime: new Date(Math.floor(timeOrigin)).toISOString(),
            getContent: (fn: (c: string, e: string) => void) =>
              fn(pngBase64, "base64"),
          },
        ],
      });
    });

    let assets: Asset[] = [];
    let active = false;
    const session = createInspectionSession(
      (list) => {
        assets = list;
      },
      (flag) => {
        active = flag;
      },
    );

    session.start();
    expect(active).toBe(true);
    expect(assets).toHaveLength(1);
    expect(assets[0]?.name).toBe("asset-hero.png");
    expect(assets[0]?.sources).toEqual(["network", "dom"]);
    expect(assets[0]?.dimensions).toEqual({ width: 120, height: 60 });

    for (const fn of navListeners) fn();
    expect(active).toBe(false);
    expect(assets).toHaveLength(0);
    session.dispose();
  });

  it("recovers from a hung DOM scan eval timeout", () => {
    const timeOrigin = 1_700_000_000_000;
    let scanCalls = 0;
    evalMock.mockImplementation(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        if (expr.includes("timeOrigin")) {
          cb({ timeOrigin }, undefined);
        } else {
          scanCalls += 1;
          if (scanCalls === 2) {
            cb({ urls: [], svgs: [] }, undefined);
          }
        }
      },
    );
    harMock.mockImplementation((cb: (log: { entries: unknown[] }) => void) =>
      cb({ entries: [] }),
    );

    const session = createInspectionSession(
      () => {},
      () => {},
    );
    session.start();
    expect(scanCalls).toBe(1);
    session.scan();
    expect(scanCalls).toBe(1);
    vi.advanceTimersByTime(10000);
    session.scan();
    expect(scanCalls).toBe(2);
    session.dispose();
  });
});
