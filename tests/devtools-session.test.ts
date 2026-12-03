import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInspectionSession } from "../lib/assets/devtools";
import type { Asset } from "../types/asset";

const DOCUMENT_INFO_QUERY =
  "({ timeOrigin: performance.timeOrigin, origin: location.origin })";

describe("DevTools asset inspection session", () => {
  const reqListeners = new Set<(entry: unknown) => void>();
  const navListeners = new Set<(url: string) => void>();
  let evalMock: ReturnType<typeof vi.fn>;
  let harMock: ReturnType<typeof vi.fn>;
  let resourcesMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
    evalMock = vi.fn();
    harMock = vi.fn();
    resourcesMock = vi.fn((cb: (resources: unknown[]) => void) => cb([]));
    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: { eval: evalMock, getResources: resourcesMock },
        network: {
          getHAR: harMock,
          onRequestFinished: {
            addListener: (fn: (entry: unknown) => void) => reqListeners.add(fn),
            removeListener: (fn: (entry: unknown) => void) =>
              reqListeners.delete(fn),
          },
          onNavigated: {
            addListener: (fn: (url: string) => void) => navListeners.add(fn),
            removeListener: (fn: (url: string) => void) =>
              navListeners.delete(fn),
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
        if (expr === DOCUMENT_INFO_QUERY) {
          cb({ timeOrigin, origin: "https://example.test" }, undefined);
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
    expect(assets[0]?.name).toBe("hero.png");
    expect(assets[0]?.sources).toEqual(["network", "dom"]);
    expect(assets[0]?.dimensions).toEqual({ width: 120, height: 60 });
    const hero = assets[0];
    if (!hero) throw new Error("missing asset");
    expect(session.sourceDetails(hero)).toEqual({
      url: "https://example.test/hero.png",
      mime: "image/png",
      httpStatus: 200,
    });

    for (const fn of [...navListeners]) fn("https://other.test/");
    expect(active).toBe(false);
    expect(assets).toHaveLength(0);
    expect(session.sourceDetails(hero)).toBeNull();
    session.dispose();
  });

  it("reads network SVGs with unknown HAR size, ambiguous MIME, BOM, and missing body diagnostics", async () => {
    const timeOrigin = 1_700_000_000_000;
    evalMock.mockImplementation(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        if (expr === DOCUMENT_INFO_QUERY) {
          cb({ timeOrigin, origin: "https://example.test" }, undefined);
        } else {
          cb({ urls: [], svgs: [] }, undefined);
        }
      },
    );
    harMock.mockImplementation((cb: (log: { entries: unknown[] }) => void) => {
      cb({
        entries: [
          {
            request: {
              method: "GET",
              url: "https://example.test/wood.svg?fixture=1",
            },
            response: {
              status: 200,
              content: { mimeType: "text/plain" },
            },
            startedDateTime: new Date(timeOrigin).toISOString(),
            getContent: (fn: (c: string, e: string) => void) =>
              fn(
                '\uFEFF<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#db963b"/></svg>',
                "",
              ),
          },
          {
            request: {
              method: "GET",
              url: "https://example.test/evicted.svg",
            },
            response: {
              status: 200,
              content: { mimeType: "image/svg+xml" },
            },
            startedDateTime: new Date(timeOrigin).toISOString(),
            getContent: (fn: (c: string, e: string) => void) => fn("", ""),
          },
        ],
      });
    });

    let assets: Asset[] = [];
    const session = createInspectionSession(
      (list) => {
        assets = list;
      },
      () => {},
    );
    session.start();
    expect(assets).toHaveLength(2);
    const wood = assets[0];
    const evicted = assets[1];
    expect(wood?.name).toBe("wood.svg");
    expect(wood?.readable).toBe(true);
    if (!wood || !evicted) throw new Error("missing expected assets");

    const blob = await session.read(wood);
    expect(blob.type).toBe("image/svg+xml");
    // Cached read does not throw and updates size cleanly.
    expect(assets[0]?.size).toBe(blob.size);
    expect(assets[0]?.status).toBe("ready");

    await expect(session.read(evicted)).rejects.toThrow("unavailable");
    expect(assets[1]?.status).toBe("source_unavailable");
    expect(assets[1]?.diagnostic?.stage).toBe("response_availability");
    session.dispose();
  });

  it("recovers from a hung DOM scan eval timeout", () => {
    const timeOrigin = 1_700_000_000_000;
    let scanCalls = 0;
    evalMock.mockImplementation(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        if (expr === DOCUMENT_INFO_QUERY) {
          cb({ timeOrigin, origin: "https://example.test" }, undefined);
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

  it("recovers an exact loaded cross-origin SVG when the HAR body is missing", async () => {
    const timeOrigin = 1_700_000_000_000;
    const url = "https://cdn.other.test/wood.svg?v=1";
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#db963b"/></svg>';
    evalMock.mockImplementation(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        cb(
          expr === DOCUMENT_INFO_QUERY
            ? { timeOrigin, origin: "https://example.test" }
            : { urls: [], svgs: [] },
          undefined,
        );
      },
    );
    harMock.mockImplementation((cb: (log: { entries: unknown[] }) => void) =>
      cb({
        entries: [
          {
            request: { method: "GET", url },
            response: {
              status: 200,
              content: { mimeType: "image/svg+xml" },
            },
            startedDateTime: new Date(timeOrigin).toISOString(),
            getContent: (fn: (c: string, e: string) => void) => fn("", ""),
          },
        ],
      }),
    );
    const matchingRead = vi.fn((cb: (c: string, e: string) => void) =>
      cb(svg, ""),
    );
    const unrelatedRead = vi.fn();
    resourcesMock.mockImplementation((cb: (resources: unknown[]) => void) =>
      cb([
        {
          url: "https://cdn.other.test/wood.svg?v=2",
          getContent: unrelatedRead,
        },
        { url, getContent: matchingRead },
      ]),
    );
    let assets: Asset[] = [];
    const session = createInspectionSession(
      (list) => {
        assets = list;
      },
      () => {},
    );
    session.start();
    const asset = assets[0];
    if (!asset) throw new Error("missing asset");
    expect((await session.read(asset)).type).toBe("image/svg+xml");
    expect(assets[0]?.name).toBe("wood.svg");
    expect(assets[0]?.status).toBe("ready");
    expect(matchingRead).toHaveBeenCalledTimes(1);
    expect(unrelatedRead).not.toHaveBeenCalled();
    await session.read(asset);
    expect(matchingRead).toHaveBeenCalledTimes(1);
    session.dispose();
  });

  it("resumes on same-origin navigation but clears previous-document state", () => {
    let timeOrigin = 1_700_000_000_000;
    evalMock.mockImplementation(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        cb(
          expr === DOCUMENT_INFO_QUERY
            ? { timeOrigin, origin: "https://example.test" }
            : { urls: [], svgs: [] },
          undefined,
        );
      },
    );
    harMock.mockImplementation((cb: (log: { entries: unknown[] }) => void) =>
      cb({ entries: [] }),
    );
    let active = false;
    const session = createInspectionSession(
      () => {},
      (flag) => {
        active = flag;
      },
    );
    session.start();
    timeOrigin += 5000;
    for (const fn of [...navListeners]) fn("https://example.test/reload");
    expect(active).toBe(true);
    expect(harMock).toHaveBeenCalledTimes(2);
    expect(navListeners.size).toBe(1);
    expect(reqListeners.size).toBe(1);
    for (const fn of [...navListeners]) fn("https://other.test/");
    expect(active).toBe(false);
    expect(navListeners.size).toBe(0);
    session.dispose();
  });
});
