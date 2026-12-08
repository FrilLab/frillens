import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectDocumentAssets, parseDomSnapshot } from "../lib/assets/dom";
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

  it("does not retain image URLs in media-only observation and replaces the previous scope", () => {
    expect(quickObserver("start", origin)).toBe(true);
    expect(scope.__frillensQuickObservationV1?.urls.size).toBeGreaterThan(0);
    const video = document.querySelector("video");
    if (!video) throw new Error("Missing fixture video");
    video.src = "/owned.mp4";
    expect(
      quickObserver("start", origin, {
        images: false,
        media: true,
        models: false,
        fonts: false,
      }),
    ).toBe(true);
    expect(scope.__frillensQuickObservationV1?.urls.size).toBe(0);
    expect(
      scope.__frillensQuickObservationV1?.media.has(`${origin}/owned.mp4`),
    ).toBe(true);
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

  it("discovers extensionless manifests from MIME without reading bodies or collecting segments", () => {
    const entries = [
      {
        name: "/opaque-a",
        contentType: "Application/X-MPEGURL; charset=utf-8",
      },
      { name: "/opaque-b", contentType: "application/dash+xml" },
      { name: "/opaque-c", contentType: "audio/x-mpegurl" },
      { name: "/standard.m3u8", contentType: "" },
      { name: "/segment-a", contentType: "video/mp2t" },
      { name: "/segment-b", contentType: "video/iso.segment" },
      { name: "/segment-c", contentType: "video/mp4" },
      { name: "/opaque-api", contentType: "application/json" },
      { name: "/unknown", contentType: "" },
      {
        name: "/failed",
        contentType: "application/dash+xml",
        responseStatus: 403,
      },
      {
        name: "/partial",
        contentType: "application/dash+xml",
        responseStatus: 206,
      },
      {
        name: "/beacon",
        contentType: "application/dash+xml",
        initiatorType: "beacon",
      },
    ];
    const timings = entries.map(({ name, ...entry }) => ({
      entryType: "resource",
      startTime: 0,
      duration: 0,
      toJSON: () => ({}),
      initiatorType: "fetch",
      responseStatus: 200,
      decodedBodySize: 1000,
      ...entry,
      name: origin + name,
    }));
    vi.spyOn(performance, "getEntriesByType").mockReturnValue(timings);
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(quickObserver("start", origin)).toBe(true);
    const snapshot = parseDomSnapshot(quickMediaSnapshot(origin));
    expect(snapshot.media).toEqual([
      {
        url: `${origin}/opaque-a`,
        format: "hls",
        category: "video",
        observedMime: "application/vnd.apple.mpegurl",
        status: "stream_manifest",
      },
      {
        url: `${origin}/opaque-b`,
        format: "dash",
        category: "video",
        observedMime: "application/dash+xml",
        status: "stream_manifest",
      },
      {
        url: `${origin}/opaque-c`,
        format: "hls",
        category: "video",
        observedMime: "application/vnd.apple.mpegurl",
        status: "stream_manifest",
      },
      {
        url: `${origin}/standard.m3u8`,
        format: "hls",
        category: "video",
        observedMime: "application/vnd.apple.mpegurl",
        status: "stream_manifest",
      },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("keeps observed manifest candidates protected after an encrypted MSE event", () => {
    const url = `${origin}/opaque`;
    const timing = {
      name: url,
      entryType: "resource",
      startTime: 0,
      duration: 0,
      toJSON: () => ({}),
      initiatorType: "fetch",
      responseStatus: 200,
      contentType: "application/x-mpegurl",
    };
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([timing]);
    const video = document.querySelector("video");
    if (!video) throw new Error("missing video");
    video.src = `blob:${origin}/fixture`;
    expect(quickObserver("start", origin)).toBe(true);
    video.dispatchEvent(new dom.window.Event("encrypted"));
    expect(parseDomSnapshot(quickMediaSnapshot(origin)).media).toContainEqual({
      url,
      format: "hls",
      category: "video",
      observedMime: "application/vnd.apple.mpegurl",
      status: "protected",
    });
    vi.restoreAllMocks();
  });

  it("clears on pagehide", () => {
    quickObserver("start", origin);
    window.dispatchEvent(new dom.window.Event("pagehide"));
    expect(scope.__frillensQuickObservationV1).toBeUndefined();
  });

  it("matches observation generation across alphabetically reordered executeScript selection keys and discovers open shadow DOM video", () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const shadowVideo = document.createElement("video");
    shadowVideo.src = "/shadow-clip.mp4";
    shadow.appendChild(shadowVideo);
    document.body.appendChild(host);

    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal(
      "getComputedStyle",
      dom.window.getComputedStyle.bind(dom.window),
    );
    vi.stubGlobal("HTMLCanvasElement", dom.window.HTMLCanvasElement);
    vi.stubGlobal("SVGSVGElement", dom.window.SVGSVGElement);
    vi.stubGlobal("HTMLIFrameElement", dom.window.HTMLIFrameElement);
    vi.stubGlobal("CSSStyleRule", dom.window.CSSStyleRule);
    vi.stubGlobal("CSSFontFaceRule", dom.window.CSSFontFaceRule);

    expect(quickObserver("start", origin)).toBe(true);
    expect(
      scope.__frillensQuickObservationV1?.media.has(
        `${origin}/shadow-clip.mp4`,
      ),
    ).toBe(true);

    // Simulate Chromium base::Value::Dict alphabetical key sorting on executeScript args.
    const reorderedSelection = {
      fonts: true,
      images: true,
      media: true,
      models: true,
    };
    const collected = collectDocumentAssets(
      [],
      {
        maxInlineBytes: 1024,
        maxInlineTotalBytes: 4096,
        maxInlineResults: 10,
        maxNodeStylesPerSvg: 10,
        maxNodeStylesPerScan: 100,
      },
      true,
      true,
      reorderedSelection,
    );
    expect("generation" in collected && typeof collected.generation).toBe(
      "string",
    );
    expect(
      "generation" in collected ? (collected.generation?.length ?? 0) : 0,
    ).toBeGreaterThan(0);
    expect(
      collected.media.some((m) => m.url === `${origin}/shadow-clip.mp4`),
    ).toBe(true);
  });
});
