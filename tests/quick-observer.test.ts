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

  it("retains distinct extensionless font subsets using observed evidence", () => {
    const first = "https://cdn.test/font?kit=one";
    const second = "https://cdn.test/font?kit=two";
    const css = "https://cdn.test/style?kit=one";
    const failed = "https://cdn.test/font?kit=failed";
    const opaque = "https://fonts.gstatic.com/l/font?kit=three";
    const unrelated = "https://other.test/l/font?kit=three";
    const style = document.createElement("style");
    style.textContent = `@font-face { font-family: Subset; src: url("${second}"); }`;
    document.head.append(style);
    const timing = vi.spyOn(performance, "getEntriesByType").mockReturnValue(
      [
        { name: first, initiatorType: "css", contentType: "font/woff2" },
        { name: second, initiatorType: "css" },
        { name: css, initiatorType: "css", contentType: "text/css" },
        { name: failed, initiatorType: "font", responseStatus: 404 },
        { name: opaque, initiatorType: "css", responseStatus: 0 },
        { name: unrelated, initiatorType: "css", responseStatus: 0 },
      ].map(
        (entry) =>
          ({
            entryType: "resource",
            ...entry,
          }) as Partial<PerformanceResourceTiming> as PerformanceResourceTiming,
      ),
    );
    try {
      expect(quickObserver("start", origin)).toBe(true);
      expect(quickMediaSnapshot(origin)?.urls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ url: first, fontEvidence: true }),
          expect.objectContaining({ url: second, fontEvidence: true }),
          expect.objectContaining({ url: opaque, fontEvidence: true }),
        ]),
      );
      expect(scope.__frillensQuickObservationV1?.urls.has(css)).toBe(false);
      expect(scope.__frillensQuickObservationV1?.urls.has(unrelated)).toBe(
        false,
      );
      expect(scope.__frillensQuickObservationV1?.urls.has(failed)).toBe(false);
      quickObserver("stop", origin);
      expect(
        quickObserver("start", origin, {
          images: true,
          media: false,
          models: false,
          fonts: false,
        }),
      ).toBe(true);
      expect(scope.__frillensQuickObservationV1?.urls.has(first)).toBe(false);
    } finally {
      timing.mockRestore();
    }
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

  it("observes lazy mutations and promotes the exact candidate after load", async () => {
    const image = document.createElement("img");
    image.setAttribute("loading", "lazy");
    image.setAttribute("data-srcset", "/small.jpg 400w, /big.jpg 1600w");
    document.body.append(image);
    expect(quickObserver("start", origin)).toBe(true);
    expect(quickMediaSnapshot(origin)?.urls).toContainEqual({
      url: `${origin}/big.jpg`,
      source: "dom",
      declaredImage: { width: 1600 },
    });
    image.setAttribute("data-original", "/full.jpg");
    await vi.advanceTimersByTimeAsync(1000);
    expect(quickMediaSnapshot(origin)?.urls).toContainEqual({
      url: `${origin}/full.jpg`,
      source: "dom",
      declaredImage: {},
    });
    image.src = "/big.jpg";
    Object.defineProperties(image, {
      currentSrc: { value: image.src },
      complete: { value: true },
      naturalWidth: { value: 1600 },
      naturalHeight: { value: 900 },
    });
    image.dispatchEvent(new dom.window.Event("load"));
    const entries = quickMediaSnapshot(origin)?.urls.filter(
      (item) => item.url === image.src,
    );
    expect(entries).toEqual([
      {
        url: image.src,
        source: "dom",
        observedSize: undefined,
        dimensions: { width: 1600, height: 900 },
      },
    ]);
  });

  it("retains more than 80 declared candidates with current image priority", () => {
    for (let index = 0; index < 100; index++) {
      const image = document.createElement("img");
      image.setAttribute("data-src", `/variant-${index}.png`);
      document.body.append(image);
    }
    expect(quickObserver("start", origin)).toBe(true);
    const snapshot = quickMediaSnapshot(origin);
    expect(snapshot?.urls).toHaveLength(102);
    expect(snapshot?.urls[0]?.url).toBe(`${origin}/initial.png`);
    expect(snapshot?.urls[1]?.url).toBe(`${origin}/poster.webp`);
    expect(snapshot?.limitReached).toBe(false);
  });

  it("bounds long declared URLs and preserves current image priority", () => {
    for (let index = 0; index < 100; index++) {
      const image = document.createElement("img");
      image.setAttribute(
        "data-src",
        `/variant-${index}.png?${"x".repeat(6000)}`,
      );
      document.body.append(image);
    }
    expect(quickObserver("start", origin)).toBe(true);
    const snapshot = quickMediaSnapshot(origin);
    expect(snapshot?.limitReached).toBe(true);
    expect(snapshot?.urls.length).toBeLessThan(102);
    expect(snapshot?.urls[0]?.url).toBe(`${origin}/initial.png`);
    expect(snapshot?.urls[1]?.url).toBe(`${origin}/poster.webp`);
  });

  it("collects more than 100 fonts and 30 advanced assets", () => {
    const entries = [
      ...Array.from({ length: 120 }, (_, index) => ({
        name: `https://cdn.test/font-${index}.woff2`,
        initiatorType: "css",
        responseStatus: 200,
      })),
      ...Array.from({ length: 40 }, (_, index) => ({
        name: `https://cdn.test/model-${index}.glb`,
        initiatorType: "fetch",
        responseStatus: 200,
      })),
    ].map(
      (entry) =>
        ({ entryType: "resource", ...entry }) as PerformanceResourceTiming,
    );
    vi.spyOn(performance, "getEntriesByType").mockReturnValue(entries);
    try {
      expect(quickObserver("start", origin)).toBe(true);
      const snapshot = quickMediaSnapshot(origin);
      expect(
        snapshot?.urls.filter((item) =>
          item.url.startsWith("https://cdn.test/"),
        ),
      ).toHaveLength(160);
      expect(snapshot?.limitReached).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("continues scanning images beyond the first 3000 elements", async () => {
    document.body.innerHTML = `${"<div></div>".repeat(3100)}<img src="/late.png">`;
    expect(quickObserver("start", origin)).toBe(true);
    expect(quickMediaSnapshot(origin)?.scanning).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    const snapshot = quickMediaSnapshot(origin);
    expect(snapshot?.scanning).toBe(false);
    expect(
      snapshot?.urls.some((item) => item.url === `${origin}/late.png`),
    ).toBe(true);
  });

  it("does not observe a different origin and expires cleanly", () => {
    expect(quickObserver("start", "https://other.test")).toBe(false);
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
    expect(quickObserver("start", origin)).toBe(true);
    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
  });

  it("clears on pagehide", () => {
    quickObserver("start", origin);
    window.dispatchEvent(new dom.window.Event("pagehide"));
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
  });

  it("keeps posters while excluding media sources", () => {
    dom.window.document.body.innerHTML =
      '<video src="/movie.mp4" poster="/poster.webp"></video><audio src="/audio.mp3"></audio>';
    expect(quickObserver("start", origin)).toBe(true);
    const snapshot = quickMediaSnapshot(origin);
    expect(snapshot?.urls.map((item) => item.url)).toContain(
      `${origin}/poster.webp`,
    );
    expect(snapshot?.urls.map((item) => item.url)).not.toContain(
      `${origin}/movie.mp4`,
    );
    expect(snapshot?.urls.map((item) => item.url)).not.toContain(
      `${origin}/audio.mp3`,
    );
    expect(snapshot?.media).toEqual([]);
  });
});
