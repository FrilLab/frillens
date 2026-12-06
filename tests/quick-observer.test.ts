import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  quickMediaSnapshot,
  quickObserver,
} from "../lib/assets/quick-observer";

describe("isolated document URL observer", () => {
  let dom: JSDOM;
  const origin = "https://example.test";
  const scope = globalThis as typeof globalThis & {
    __frillensQuickObservationV1?: {
      urls: Set<string>;
      sizes: Map<string, number>;
      media: Map<string, unknown>;
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    dom = new JSDOM(
      '<img src="/initial.png"><video poster="/poster.webp"></video>',
      { url: origin },
    );
    for (const key of [
      "window",
      "document",
      "location",
      "NodeFilter",
      "Element",
      "HTMLImageElement",
      "HTMLVideoElement",
      "MutationObserver",
    ] as const) {
      vi.stubGlobal(key, key === "window" ? dom.window : dom.window[key]);
    }
    vi.stubGlobal("PerformanceObserver", undefined);
  });

  afterEach(() => {
    quickObserver("stop", origin);
    dom.window.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retains previously observed image URLs and stops without fetching", () => {
    expect(quickObserver("start", origin)).toBe(true);
    expect(scope.__frillensQuickObservationV1?.urls).toEqual(
      new Set([`${origin}/initial.png`, `${origin}/poster.webp`]),
    );
    const img = document.createElement("img");
    img.src = "/later.jpg";
    document.body.append(img);
    img.dispatchEvent(new dom.window.Event("load"));
    img.remove();
    expect(
      scope.__frillensQuickObservationV1?.urls.has(`${origin}/later.jpg`),
    ).toBe(true);
    expect(quickMediaSnapshot(origin)?.urls).toContainEqual({
      url: `${origin}/later.jpg`,
      source: "dom",
      observedSize: undefined,
    });
    expect(quickObserver("start", origin)).toBe(true);
    expect(quickObserver("stop", origin)).toBe(true);
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
  });

  it("retains visible decoded image sizes without fetching response bodies", () => {
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      {
        name: `${origin}/initial.png`,
        entryType: "resource",
        initiatorType: "img",
        decodedBodySize: 2048,
      } as PerformanceResourceTiming,
      {
        name: `${origin}/unknown.png`,
        entryType: "resource",
        initiatorType: "img",
        decodedBodySize: 0,
      } as PerformanceResourceTiming,
    ]);
    expect(quickObserver("start", origin)).toBe(true);
    expect(scope.__frillensQuickObservationV1?.sizes).toEqual(
      new Map([[`${origin}/initial.png`, 2048]]),
    );
    vi.restoreAllMocks();
  });

  it("discovers observed external fonts and model/texture timing candidates", () => {
    const font = "https://cdn.test/roboto.woff2";
    const preload = "https://cdn.test/preload.woff";
    const failed = "https://cdn.test/failed.woff2";
    const model = "https://cdn.test/model.glb";
    const unrelated = "https://cdn.test/request.woff2";
    const texture = "https://cdn.test/texture.ktx2?version=1";
    const hdr = "https://cdn.test/lighting.hdr";
    const rejected = "https://cdn.test/missing.gltf";
    const partial = "https://cdn.test/partial.glb";
    vi.spyOn(performance, "getEntriesByType").mockReturnValue(
      [
        { name: font, initiatorType: "css", responseStatus: 0 },
        { name: preload, initiatorType: "link", responseStatus: 304 },
        { name: failed, initiatorType: "css", responseStatus: 404 },
        { name: model, initiatorType: "fetch", responseStatus: 200 },
        { name: texture, initiatorType: "xmlhttprequest", responseStatus: 0 },
        { name: hdr, initiatorType: "fetch", responseStatus: 304 },
        { name: rejected, initiatorType: "fetch", responseStatus: 404 },
        { name: partial, initiatorType: "fetch", responseStatus: 206 },
        { name: unrelated, initiatorType: "fetch", responseStatus: 200 },
      ].map(
        (entry) =>
          ({ entryType: "resource", ...entry }) as PerformanceResourceTiming,
      ),
    );
    expect(quickObserver("start", origin)).toBe(true);
    const urls = quickMediaSnapshot(origin)?.urls.map((item) => item.url);
    expect(urls).toContain(font);
    expect(urls).toContain(preload);
    expect(urls).not.toContain(failed);
    expect(urls).toContain(model);
    expect(urls).toContain(texture);
    expect(urls).toContain(hdr);
    expect(urls).not.toContain(rejected);
    expect(urls).not.toContain(partial);
    expect(urls).not.toContain(unrelated);
    vi.restoreAllMocks();
  });

  it("retains fetch raster candidates without admitting unrelated images", () => {
    const texture = `${origin}/albedo.png?v=1`;
    const rejected = `${origin}/failed.jpg`;
    vi.spyOn(performance, "getEntriesByType").mockReturnValue(
      [
        { name: texture, initiatorType: "fetch", responseStatus: 200 },
        { name: rejected, initiatorType: "fetch", responseStatus: 404 },
      ].map(
        (entry) =>
          ({ entryType: "resource", ...entry }) as PerformanceResourceTiming,
      ),
    );
    expect(quickObserver("start", origin)).toBe(true);
    const snapshot = quickMediaSnapshot(origin);
    expect(snapshot?.urls.map((item) => item.url)).not.toContain(texture);
    expect(snapshot?.textureCandidates).toEqual([
      { url: texture, source: "dom", observedSize: undefined },
    ]);
    vi.restoreAllMocks();
  });

  it("updates known CSS resource sizes without registering unrelated requests", () => {
    quickObserver("start", origin);
    const url = `${origin}/background.webp`;
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      {
        name: url,
        entryType: "resource",
        initiatorType: "css",
        decodedBodySize: 8192,
        responseStatus: 200,
      } as PerformanceResourceTiming,
      {
        name: `${origin}/partial.webp`,
        entryType: "resource",
        decodedBodySize: 128,
        responseStatus: 206,
      } as PerformanceResourceTiming,
    ]);
    expect(
      quickMediaSnapshot(origin, [url, `${origin}/partial.webp`])?.sizeUpdates,
    ).toEqual([{ url, observedSize: 8192 }]);
    expect(scope.__frillensQuickObservationV1?.urls.has(url)).toBe(false);
    vi.restoreAllMocks();
  });

  it("excludes known external single pixels and does not reintroduce timing records", () => {
    const pixel = "https://ads.test/cookie";
    const img = document.createElement("img");
    img.src = pixel;
    Object.defineProperties(img, {
      complete: { value: true },
      naturalWidth: { value: 1 },
      naturalHeight: { value: 1 },
    });
    document.body.append(img);
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      {
        name: pixel,
        entryType: "resource",
        initiatorType: "img",
        decodedBodySize: 43,
      } as PerformanceResourceTiming,
    ]);
    expect(quickObserver("start", origin)).toBe(true);
    expect(
      quickMediaSnapshot(origin)?.urls.some((item) => item.url === pixel),
    ).toBe(false);
    expect(quickMediaSnapshot(origin)?.suppressedImageUrls).toEqual([pixel]);
    vi.restoreAllMocks();
  });

  it("removes a late-loaded pixel but retains legitimate small images", () => {
    quickObserver("start", origin);
    const img = document.createElement("img");
    img.src = "https://ads.test/getuid";
    document.body.append(img);
    img.dispatchEvent(new dom.window.Event("load"));
    expect(
      quickMediaSnapshot(origin)?.urls.some((item) => item.url === img.src),
    ).toBe(true);
    Object.defineProperties(img, {
      complete: { value: true },
      naturalWidth: { value: 1 },
      naturalHeight: { value: 1 },
    });
    img.dispatchEvent(new dom.window.Event("load"));
    expect(
      quickMediaSnapshot(origin)?.urls.some((item) => item.url === img.src),
    ).toBe(false);
    const icon = document.createElement("img");
    icon.src = "https://cdn.test/image";
    Object.defineProperties(icon, {
      complete: { value: true },
      naturalWidth: { value: 16 },
      naturalHeight: { value: 16 },
    });
    document.body.append(icon);
    icon.dispatchEvent(new dom.window.Event("load"));
    expect(quickMediaSnapshot(origin)?.urls).toContainEqual({
      url: icon.src,
      source: "dom",
      observedSize: undefined,
      dimensions: { width: 16, height: 16 },
    });
  });

  it("does not observe a different origin and expires cleanly", () => {
    expect(quickObserver("start", "https://other.test")).toBe(false);
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
    expect(quickObserver("start", origin)).toBe(true);
    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
  });

  it("retains late and replaced carousel media without fetching", () => {
    quickObserver("start", origin);
    const video = document.querySelector("video");
    if (!video) throw new Error("missing video");
    for (const name of ["one.mp4", "two.mp4", "three.mov"]) {
      video.src = `/${name}`;
      video.dispatchEvent(new dom.window.Event("loadstart"));
    }
    expect([
      ...(scope.__frillensQuickObservationV1?.media.keys() ?? []),
    ]).toEqual([
      `${origin}/one.mp4`,
      `${origin}/two.mp4`,
      `${origin}/three.mov`,
    ]);
    expect(
      scope.__frillensQuickObservationV1?.urls.has(`${origin}/one.mp4`),
    ).toBe(false);
  });

  it("clears on pagehide", () => {
    quickObserver("start", origin);
    window.dispatchEvent(new dom.window.Event("pagehide"));
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
  });
});
