import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBatchZip } from "../lib/assets/batch";
import { createInspectionSession } from "../lib/assets/devtools";
import { parseRasterDimensions } from "../lib/assets/dimensions";
import { collectDocumentAssets, DOM_SCAN_LIMITS } from "../lib/assets/dom";
import { exportName } from "../lib/assets/export";
import { assetFilename, networkImage } from "../lib/assets/resource";
import { SVG_VISUAL_PROPERTIES } from "../lib/assets/svg/styles";
import { safeZipName } from "../lib/assets/zip";
import { createFixtureAssets } from "../scripts/fixtures/assets.mjs";
import type { Asset } from "../types/asset";

const DOCUMENT_INFO_QUERY =
  "({ timeOrigin: performance.timeOrigin, origin: location.origin })";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_2X2_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNgYGBgZGBg+M/AAAzhAwEA2gECAQc2lQAAAABJRU5ErkJggg==";

describe("Phase 3: Network candidate discovery & revision refresh (#37)", () => {
  const reqListeners = new Set<(entry: unknown) => void>();
  const navListeners = new Set<(url: string) => void>();

  beforeEach(() => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
  });

  afterEach(() => {
    reqListeners.clear();
    navListeners.clear();
    vi.unstubAllGlobals();
  });

  it("handles 304, image/apng, generic MIME with extension, and rejects 206/401", () => {
    const ok304 = networkImage({
      request: { method: "GET", url: "https://example.test/cached.png" },
      response: { status: 304, content: { mimeType: "image/png", size: 68 } },
      startedDateTime: new Date(1000).toISOString(),
      getContent: () => {},
    });
    expect(ok304?.format).toBe("png");

    const apng = networkImage({
      request: { method: "GET", url: "https://example.test/anim.apng" },
      response: { status: 200, content: { mimeType: "image/apng", size: 120 } },
      startedDateTime: new Date(1000).toISOString(),
      getContent: () => {},
    });
    expect(apng?.category).toBe("animation");
    expect(apng?.format).toBe("png");

    const octet = networkImage({
      request: { method: "GET", url: "https://example.test/raw.webp" },
      response: {
        status: 200,
        content: { mimeType: "application/octet-stream", size: 120 },
      },
      startedDateTime: new Date(1000).toISOString(),
      getContent: () => {},
    });
    expect(octet?.format).toBe("webp");
    expect(octet?.formatConfidence).toBe("inferred");

    expect(
      networkImage({
        request: { method: "GET", url: "https://example.test/p.png" },
        response: { status: 206, content: { mimeType: "image/png", size: 16 } },
        startedDateTime: new Date(1000).toISOString(),
        getContent: () => {},
      }),
    ).toBeNull();

    expect(
      networkImage({
        request: { method: "GET", url: "https://example.test/auth.png" },
        response: { status: 401, content: { mimeType: "image/png", size: 0 } },
        startedDateTime: new Date(1000).toISOString(),
        getContent: () => {},
      }),
    ).toBeNull();
  });

  it("promotes extensionless DOM+network generic MIME responses and refreshes changed URL bytes", async () => {
    let assets: Asset[] = [];
    const evalMock = vi.fn(
      (expr: string, cb: (r: unknown, e: unknown) => void) => {
        if (expr === DOCUMENT_INFO_QUERY) {
          cb({ timeOrigin: 1000, origin: "https://example.test" }, undefined);
        } else {
          cb(
            {
              urls: [
                { url: "https://example.test/api/img/42", source: "dom" },
                { url: "https://example.test/changing.png", source: "dom" },
              ],
              svgs: [],
            },
            undefined,
          );
        }
      },
    );
    const harMock = vi.fn((cb: (log: { entries: unknown[] }) => void) =>
      cb({
        entries: [
          {
            request: { method: "GET", url: "https://example.test/api/img/42" },
            response: {
              status: 200,
              content: { mimeType: "application/octet-stream", size: 68 },
            },
            startedDateTime: new Date(1000).toISOString(),
            getContent: (cb2: (c: string, e: string) => void) =>
              cb2(PNG_1X1_B64, "base64"),
          },
          {
            request: {
              method: "GET",
              url: "https://example.test/changing.png",
            },
            response: {
              status: 200,
              content: { mimeType: "image/png", size: 68 },
            },
            startedDateTime: new Date(1000).toISOString(),
            getContent: (cb2: (c: string, e: string) => void) =>
              cb2(PNG_1X1_B64, "base64"),
          },
        ],
      }),
    );

    vi.stubGlobal("chrome", {
      devtools: {
        inspectedWindow: { eval: evalMock, getResources: vi.fn((c) => c([])) },
        network: {
          getHAR: harMock,
          onRequestFinished: {
            addListener: (fn: (e: unknown) => void) => reqListeners.add(fn),
            removeListener: (fn: (e: unknown) => void) =>
              reqListeners.delete(fn),
          },
          onNavigated: {
            addListener: (fn: (u: string) => void) => navListeners.add(fn),
            removeListener: (fn: (u: string) => void) =>
              navListeners.delete(fn),
          },
        },
      },
    });

    const session = createInspectionSession(
      (list) => {
        assets = list;
      },
      () => {},
    );
    session.start();

    const extless = assets.find((a) => a.name === "42");
    expect(extless?.readable).toBe(true);
    if (!extless) throw new Error("missing extensionless asset");
    const blob = await session.read(extless);
    expect(blob.type).toBe("image/png");
    expect(assets.find((a) => a.id === extless.id)?.name).toBe("42.png");

    // Read changing.png v1
    const changing = assets.find((a) => a.name === "changing.png");
    if (!changing) throw new Error("missing changing.png");
    const b1 = await session.read(changing);
    expect(b1.size).toBe(68);

    // Emit fresh response for changing.png with new timestamp & bytes
    for (const fn of reqListeners) {
      fn({
        request: { method: "GET", url: "https://example.test/changing.png" },
        response: {
          status: 200,
          content: { mimeType: "image/png", size: 80 },
        },
        startedDateTime: new Date(2000).toISOString(),
        getContent: (cb2: (c: string, e: string) => void) =>
          cb2(PNG_2X2_B64, "base64"),
      });
    }
    const updated = assets.find((a) => a.id === changing.id);
    expect(updated?.revision).toBe(2);
    const b2 = await session.read(updated ?? changing);
    expect(b2.size).not.toBe(b1.size);
    session.dispose();
  });
});

describe("Phase 3: Raster animation detection & filenames (#38, #40)", () => {
  it("identifies complete animation containers and preserves the APNG extension", () => {
    const { images } = createFixtureAssets();
    const fixture = (name: string) => {
      const bytes = images[name]?.[1];
      if (!bytes) throw new Error(`Missing fixture ${name}`);
      return bytes;
    };
    const apng = fixture("animated.apng");
    for (const [name, format] of [
      ["animated.apng", "png"],
      ["animated.webp", "webp"],
      ["animated.avif", "avif"],
      ["fixture.gif", "gif"],
    ] as const) {
      const bytes = fixture(name);
      expect(parseRasterDimensions(bytes, format)).toMatchObject({
        animated: true,
        frames: name === "animated.avif" ? 4 : 2,
      });
      expect(
        parseRasterDimensions(bytes.subarray(0, 32), format)?.animated,
      ).toBeUndefined();
    }
    for (const [name, format] of [
      ["fixture.png", "png"],
      ["fixture.webp", "webp"],
      ["fixture.avif", "avif"],
    ] as const) {
      expect(parseRasterDimensions(fixture(name), format)?.animated).toBe(
        false,
      );
    }
    const flaggedWebp = fixture("animated.webp").subarray(0, 30);
    expect(
      parseRasterDimensions(flaggedWebp, "webp")?.animated,
    ).toBeUndefined();
    const compatibleAvif = Uint8Array.from(fixture("animated.avif"));
    compatibleAvif.set(new TextEncoder().encode("avif"), 8);
    expect(parseRasterDimensions(compatibleAvif, "avif")?.animated).toBe(true);

    const asset: Asset = {
      id: 1,
      name: "sprite.apng",
      format: "png",
      category: "animation",
      size: 100,
      sources: ["network"],
    };
    expect(
      exportName(
        asset,
        new Blob([Uint8Array.from(apng)], { type: "image/png" }),
      ),
    ).toBe("sprite.apng");
  });

  it("sanitizes Windows reserved device names and path traversal in filenames and ZIPs", () => {
    expect(assetFilename(new URL("https://example.test/CON.png"), "png")).toBe(
      "_CON.png",
    );
    expect(assetFilename(new URL("https://example.test/nul.svg"), "svg")).toBe(
      "_nul.svg",
    );
    const used = new Set<string>();
    expect(safeZipName("../../PRN.png", used)).toBe("_PRN.png");
    expect(safeZipName("prn.png", used)).toBe("_prn-2.png");
  });

  it("reports per-file failure reasons in buildBatchZip", async () => {
    const assets: Asset[] = [
      {
        id: 1,
        name: "bad.png",
        format: "png",
        category: "image",
        size: 100,
        readable: true,
        sources: ["network"],
      },
    ];
    const failures: { name: string; reason: string }[] = [];
    const res = await buildBatchZip(
      assets,
      async () => new Blob(["not a png"], { type: "image/png" }),
      () => true,
      async () => {
        throw new Error("signature_mismatch");
      },
      undefined,
      (failure) => failures.push(failure),
    );
    expect(res?.count).toBe(0);
    expect(res?.failed).toBe(1);
    expect(failures).toEqual([
      { name: "bad.png", reason: "signature_mismatch" },
    ]);
  });
});

describe("Phase 3: DOM/CSS discovery coverage (#39)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("extracts image-set, open shadow DOM, same-origin iframe, deduplicates sources, and reports coverage", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div id="bg" style="background-image: image-set('https://example.test/a.png' 1x, 'https://example.test/b.png' 2x)"></div>
        <img src="https://example.test/a.png">
        <img src="">
        <img src="https://example.test/index.html#self">
        <div id="open-host"></div>
        <div id="closed-host"></div>
      </body></html>`,
      { url: "https://example.test/index.html" },
    );
    const openShadow = dom.window.document
      .querySelector("#open-host")
      ?.attachShadow({ mode: "open" });
    if (openShadow) {
      openShadow.innerHTML = '<img src="https://example.test/shadow.png">';
    }
    const closedShadow = dom.window.document
      .querySelector("#closed-host")
      ?.attachShadow({ mode: "closed" });
    if (closedShadow) {
      closedShadow.innerHTML = '<img src="https://example.test/closed.png">';
    }

    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("location", dom.window.location);
    vi.stubGlobal("NodeFilter", dom.window.NodeFilter);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("HTMLImageElement", dom.window.HTMLImageElement);
    vi.stubGlobal("HTMLVideoElement", dom.window.HTMLVideoElement);
    vi.stubGlobal("HTMLIFrameElement", dom.window.HTMLIFrameElement);
    vi.stubGlobal("SVGSVGElement", dom.window.SVGSVGElement);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
    vi.stubGlobal("getComputedStyle", dom.window.getComputedStyle);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    const result = collectDocumentAssets(
      SVG_VISUAL_PROPERTIES,
      DOM_SCAN_LIMITS,
    );
    expect(result.urls.map((item) => item.url)).not.toContain(
      "https://example.test/index.html",
    );
    const urls = result.urls.map((u) => u.url);
    // Deduplicated "a.png" appears once with both background and dom sources
    expect(urls.filter((u) => u === "https://example.test/a.png")).toHaveLength(
      1,
    );
    const aEntry = result.urls.find(
      (u) => u.url === "https://example.test/a.png",
    );
    expect(aEntry?.sources?.sort()).toEqual(["background", "dom"]);
    expect(urls).toContain("https://example.test/b.png");
    expect(urls).toContain("https://example.test/shadow.png");
    // Closed shadow DOM is NOT traversed
    expect(urls).not.toContain("https://example.test/closed.png");
    expect(result.coverage.scannedElements).toBeGreaterThan(0);
    expect(result.coverage.truncated).toBe(false);
    const font = "https://cdn.test/roboto.woff2";
    const timings = vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      {
        name: font,
        entryType: "resource",
        initiatorType: "css",
        responseStatus: 0,
        decodedBodySize: 0,
      } as PerformanceResourceTiming,
    ]);
    try {
      for (const includeHistory of [false, true]) {
        expect(
          collectDocumentAssets(
            SVG_VISUAL_PROPERTIES,
            DOM_SCAN_LIMITS,
            includeHistory,
          ).urls.map((item) => item.url),
        ).toContain(font);
      }
    } finally {
      timings.mockRestore();
    }
  });
});
