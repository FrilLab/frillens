import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import {
  collectDocumentAssets,
  DOM_SCAN_LIMITS,
  hasHttpAssetEvidence,
  MAX_INLINE_BYTES,
  parseDomImage,
  parseDomSnapshot,
} from "../lib/assets/dom";

describe("DOM asset metadata", () => {
  it("classifies a CSS image without exposing its query in the filename", () => {
    expect(
      parseDomImage({
        url: "https://example.test/hero.webp?x=1#fragment",
        source: "background",
      }),
    ).toMatchObject({
      url: "https://example.test/hero.webp?x=1",
      source: "background",
      classification: { format: "webp", category: "image" },
      name: "hero.webp",
    });
  });

  it("requires passive evidence for unknown external HTTP assets", () => {
    const url = "https://cdn.test/cookie";
    const origin = "https://example.test";
    expect(hasHttpAssetEvidence(url, origin)).toBe(false);
    expect(hasHttpAssetEvidence(url, origin, "unknown")).toBe(false);
    expect(hasHttpAssetEvidence(url, origin, "png")).toBe(true);
    expect(
      hasHttpAssetEvidence(url, origin, null, { width: 16, height: 16 }),
    ).toBe(true);
    expect(hasHttpAssetEvidence(url, origin, null, undefined, 128)).toBe(true);
    expect(hasHttpAssetEvidence(`${origin}/image`, origin)).toBe(true);
  });

  it("classifies observed extensionless font URLs without guessing their format", () => {
    const url = "https://cdn.test/font?kit=one";
    expect(parseDomImage({ url, source: "dom" })?.classification).toBeNull();
    expect(
      parseDomImage({ url, source: "dom", fontEvidence: true }),
    ).toMatchObject({
      url,
      classification: { format: "unknown", category: "font" },
    });
    expect(
      parseDomImage({ url, source: "background", fontEvidence: true })
        ?.classification,
    ).toBeNull();
  });

  it("keeps extensionless references for network matching", () => {
    expect(
      parseDomImage({ url: "https://example.test/image/1", source: "dom" }),
    ).toMatchObject({ classification: null });
  });

  it.each(["data:image/png;base64,AA==", "file:///a.svg", "javascript:1"])(
    "rejects unsupported URL %s",
    (url) => {
      expect(parseDomImage({ url, source: "dom" })).toBeNull();
    },
  );

  it("retains supported local references separately", () => {
    const url = "data:image/gif;base64,R0lGODlhAAE=";
    expect(parseDomSnapshot({ urls: [{ url, source: "dom" }] })).toEqual({
      urls: [],
      svgs: [],
      locals: [{ url, source: "dom" }],
      svgAmbiguousIds: [],
    });
  });

  it("keeps bounded SVG hints aligned with accepted sources", () => {
    expect(
      parseDomSnapshot({
        svgs: [42, "<svg/>"],
        svgHints: [
          { color: "#000" },
          { color: "#fff", bounds: [0, 0, 24, 24] },
        ],
      }),
    ).toMatchObject({
      svgs: ["<svg/>"],
      svgHints: [{ color: "#fff", bounds: [0, 0, 24, 24] }],
    });
  });

  it("scans bounded non-media timing in accessible same-origin frames only", () => {
    const parent = new JSDOM("<iframe></iframe><iframe></iframe>", {
      url: "https://example.test/",
    });
    const child = new JSDOM('<video poster="/poster.png"></video>', {
      url: "https://example.test/frame",
    });
    const origin = "https://example.test";
    const [allowed, inaccessible] =
      parent.window.document.querySelectorAll("iframe");
    Object.defineProperty(allowed, "contentDocument", {
      value: child.window.document,
    });
    Object.defineProperty(inaccessible, "contentDocument", { value: null });
    const timing = (path: string, initiatorType: string) => ({
      name: origin + path,
      entryType: "resource",
      initiatorType,
      decodedBodySize: 128,
      responseStatus: 200,
    });
    Object.defineProperty(child.window.performance, "getEntriesByType", {
      value: () => [
        timing("/frame-image.png", "img"),
        timing("/frame-font.woff2", "css"),
        {
          ...timing("/font?kit=one", "css"),
          contentType: "font/woff2",
        },
        timing("/frame-model.glb", "fetch"),
        timing("/frame-playlist.m3u8", "fetch"),
        timing("/opaque", "fetch"),
      ],
    });
    vi.stubGlobal("document", parent.window.document);
    vi.stubGlobal("location", parent.window.location);
    vi.stubGlobal("NodeFilter", parent.window.NodeFilter);
    vi.stubGlobal("HTMLVideoElement", parent.window.HTMLVideoElement);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("performance", {
      getEntriesByType: () => [],
      timeOrigin: 1,
    });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: () => "",
    }));
    try {
      const snapshot = parseDomSnapshot(
        collectDocumentAssets([], DOM_SCAN_LIMITS, false, true),
      );
      expect(snapshot.urls.map((item) => item.url)).toEqual(
        expect.arrayContaining([
          `${origin}/poster.png`,
          `${origin}/frame-image.png`,
          `${origin}/frame-font.woff2`,
          `${origin}/font?kit=one`,
          `${origin}/frame-model.glb`,
        ]),
      );
      expect(snapshot.urls.map((item) => item.url)).not.toContain(
        `${origin}/opaque`,
      );
      expect(snapshot.media?.some((item) => item.url.endsWith(".m3u8"))).toBe(
        false,
      );
      expect(snapshot.coverage?.skippedCrossOriginFrames).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      child.window.close();
      parent.window.close();
    }
  });

  it("finds viewer environments and nested viewer references", () => {
    const origin = "https://example.test";
    const dom = new JSDOM(
      '<model-viewer src="/hero.glb" environment-image="/studio.hdr?v=2" skybox-image="/sky.jpg"></model-viewer><div id="host"></div>',
      { url: `${origin}/` },
    );
    const shadow = dom.window.document
      .querySelector("#host")
      ?.attachShadow({ mode: "open" });
    if (!shadow) throw new Error("missing shadow root");
    shadow.innerHTML = `<model-viewer src="/nested.gltf"></model-viewer>
      <model-viewer src="blob:${origin}/12345678-1234-1234-1234-123456789abc"></model-viewer>`;
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("location", dom.window.location);
    vi.stubGlobal("NodeFilter", dom.window.NodeFilter);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("performance", {
      getEntriesByType: () => [],
      timeOrigin: 1,
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    try {
      const snapshot = parseDomSnapshot(
        collectDocumentAssets([], DOM_SCAN_LIMITS, false, true),
      );
      const found = Object.fromEntries(
        snapshot.urls.map((item) => [
          item.url.slice(origin.length),
          item.classification?.format,
        ]),
      );
      expect(found).toEqual({
        "/hero.glb": "glb",
        "/studio.hdr?v=2": "hdr",
        "/nested.gltf": "gltf",
      });
      expect(snapshot.locals).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it("collects explicit responsive and lazy variants without assigning dimensions", () => {
    const dom = new JSDOM(
      `<picture>
        <source media="(min-width: 900px)" srcset="/wide.webp 1600w, /largest.webp 2400w">
        <source data-srcset="/retina.png 2x, /normal.png 1x">
        <img src="/small.png" srcset="/small.png 400w, /large.png 1200w, /comma,name.png 1800w" data-original="/original.jpg">
      </picture>
      <img loading="lazy" src="/native-lazy.png" alt="Normal Map" data-src="/deferred.jpg" data-lazy-srcset="/lazy-small.jpg 300w, /lazy-large.jpg 900w">
      <img loading="lazy" src="/loaded-map.png" alt="Roughness">
      <video><source srcset="/not-image.mp4 2000w"></video>
      <img srcset="data:image/png;base64,AA== 1x, /safe.png 2x, /invalid.png 0w, https://user:pass@other.test/no.png 3x">
      <img data-src="javascript:alert(1)" data-original="#fragment">
      `,
      { url: "https://example.test/" },
    );
    const image = dom.window.document.querySelector("img");
    if (!image) throw new Error("missing fixture image");
    Object.defineProperties(image, {
      currentSrc: { value: "https://example.test/small.png" },
      complete: { value: true },
      naturalWidth: { value: 400 },
      naturalHeight: { value: 200 },
    });
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("location", dom.window.location);
    vi.stubGlobal("NodeFilter", dom.window.NodeFilter);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("performance", {
      getEntriesByType: () => [
        {
          name: "https://example.test/loaded-map.png",
          initiatorType: "img",
          responseStatus: 200,
          decodedBodySize: 128,
        },
      ],
      timeOrigin: 1,
    });
    vi.stubGlobal("getComputedStyle", () => ({
      getPropertyValue: () => "",
    }));
    try {
      const snapshot = parseDomSnapshot(
        collectDocumentAssets([], DOM_SCAN_LIMITS),
      );
      const urls = new Map(snapshot.urls.map((item) => [item.url, item]));
      const origin = "https://example.test";
      const candidate = (path: string) => urls.get(origin + path);
      expect(candidate("/largest.webp")?.declaredImage).toEqual({
        width: 2400,
      });
      expect(candidate("/comma,name.png")?.declaredImage).toEqual({
        width: 1800,
      });
      expect(candidate("/large.png")?.declaredImage).toEqual({ width: 1200 });
      expect(candidate("/retina.png")?.declaredImage).toEqual({ density: 2 });
      expect(candidate("/original.jpg")?.declaredImage).toEqual({});
      expect(candidate("/native-lazy.png")?.declaredImage).toEqual({});
      expect(candidate("/native-lazy.png")?.domContext?.alt).toBe("Normal Map");
      expect(candidate("/loaded-map.png")?.declaredImage).toBeUndefined();
      expect(candidate("/loaded-map.png")?.domContext?.alt).toBe("Roughness");
      expect(candidate("/loaded-map.png")?.dimensions).toBeUndefined();
      expect(candidate("/deferred.jpg")?.declaredImage).toEqual({});
      expect(candidate("/lazy-large.jpg")?.declaredImage).toEqual({
        width: 900,
      });
      expect(candidate("/safe.png")?.declaredImage).toEqual({ density: 2 });
      expect(candidate("/large.png")?.dimensions).toBeUndefined();
      expect(candidate("/small.png")?.declaredImage).toBeUndefined();
      expect(candidate("/small.png")?.dimensions).toEqual({
        width: 400,
        height: 200,
      });
      expect(candidate("/not-image.mp4")).toBeUndefined();
      expect(candidate("/invalid.png")).toBeUndefined();
      expect([...urls.keys()].some((url) => url.includes("other.test"))).toBe(
        false,
      );
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it("bounds declared image descriptor metadata", () => {
    const url = "https://example.test/image.png";
    expect(
      parseDomImage({
        url,
        source: "dom",
        declaredImage: { width: 1000000, density: Infinity },
      })?.declaredImage,
    ).toEqual({});
    expect(
      parseDomImage({
        url,
        source: "dom",
        declaredImage: { width: 1920, density: 2 },
      })?.dimensions,
    ).toBeUndefined();
  });

  it("bounds and sanitizes frame coverage", () => {
    expect(
      parseDomSnapshot({
        coverage: {
          scannedElements: 10,
          skippedCrossOriginFrames: 1000000,
          skippedClosedShadow: Infinity,
        },
      }).coverage,
    ).toEqual({
      scannedElements: 10,
      truncated: false,
      skippedCrossOriginFrames: 10000,
      skippedClosedShadow: 0,
    });
  });

  it("reads CSS image-set options without collecting MIME descriptors", () => {
    const dom = new JSDOM('<div id="asset"></div>', {
      url: "https://example.test/",
    });
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("location", dom.window.location);
    vi.stubGlobal("NodeFilter", dom.window.NodeFilter);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal(
      "getComputedStyle",
      (node: Element, pseudo: string | null) => ({
        backgroundImage:
          node.id === "asset" && pseudo === "::before"
            ? 'image-set("/first.avif" type("image/avif") 1x, url("/second.png") 2x, "/third.webp" 3x), url("/layer.png")'
            : "none",
        getPropertyValue: () => "",
      }),
    );
    try {
      const { urls } = parseDomSnapshot(
        collectDocumentAssets([], DOM_SCAN_LIMITS, false, false),
      );
      expect(urls.map(({ url }) => new URL(url).pathname).sort()).toEqual([
        "/first.avif",
        "/layer.png",
        "/second.png",
        "/third.webp",
      ]);
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it("retains more than 1000 candidate URLs within the metadata budget", () => {
    const urls = Array.from({ length: 1500 }, (_, index) => ({
      url: `https://example.test/image-${index}.png`,
      source: "dom",
    }));
    expect(parseDomSnapshot({ urls }).urls).toHaveLength(1500);
  });

  it("yields during a large scan and discovers late CSS and SVG references", async () => {
    const dom = new JSDOM(
      `${"<div></div>".repeat(3100)}<div id="late"></div><svg><image href="/late.svg"/></svg>`,
      { url: "https://example.test/" },
    );
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("location", dom.window.location);
    vi.stubGlobal("NodeFilter", dom.window.NodeFilter);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.stubGlobal("performance", {
      getEntriesByType: () => [],
      now: () => 0,
      timeOrigin: 1,
    });
    vi.stubGlobal("getComputedStyle", (node: Element) => ({
      backgroundImage: node.id === "late" ? 'url("/late.png")' : "none",
      getPropertyValue: () => "",
    }));
    try {
      const pending = collectDocumentAssets(
        [],
        DOM_SCAN_LIMITS,
        false,
        false,
        undefined,
        true,
      );
      expect(pending).toBeInstanceOf(Promise);
      const snapshot = parseDomSnapshot(await pending);
      expect(snapshot.urls.map((item) => item.url)).toEqual(
        expect.arrayContaining([
          "https://example.test/late.png",
          "https://example.test/late.svg",
        ]),
      );
      expect(snapshot.coverage?.truncated).toBe(false);
      expect(snapshot.coverage?.scannedElements).toBeGreaterThan(3000);
      expect(snapshot.svgs).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      dom.window.close();
    }
  });

  it("bounds untrusted snapshot strings", () => {
    expect(
      parseDomSnapshot({
        urls: [{ url: "bad", source: "dom" }],
        svgs: ["<svg/>", "x".repeat(MAX_INLINE_BYTES + 1), 42],
      }),
    ).toEqual({
      urls: [],
      svgs: ["<svg/>"],
      locals: [],
      svgAmbiguousIds: [],
    });
  });
});
