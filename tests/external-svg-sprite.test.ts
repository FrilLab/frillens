import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assetTrust,
  canShowAssetInSafeMode,
  trustReason,
} from "../lib/assets/asset-trust";
import { collectDocumentAssets, DOM_SCAN_LIMITS } from "../lib/assets/dom";
import { prepareAssetExport } from "../lib/assets/export";
import { isDownloadBlockedByPolicy } from "../lib/assets/native-download";
import {
  createPopupSession,
  type PopupInspectionState,
} from "../lib/assets/popup";
import { createPopupSvgSpriteController } from "../lib/assets/popup-svg-sprites";
import { detectionKey } from "../lib/assets/quick-detection";
import {
  quickMediaSnapshot,
  quickObserver,
} from "../lib/assets/quick-observer";
import {
  analyzeExternalSvgDependencies,
  prepareSpriteDocument,
  reconstructExternalSpriteConsumer,
} from "../lib/assets/svg/external-sprite";
import {
  collectInlineSvgGlobalIds,
  resolveInlineSvgs,
} from "../lib/assets/svg/resolver";
import { auditSvgTree } from "../lib/assets/svg/security";
import { SVG_VISUAL_PROPERTIES } from "../lib/assets/svg/styles";
import type { Asset } from "../types/asset";

const ORIGIN = "https://app.example.test";
const PAGE_URL = `${ORIGIN}/workspace/index.html`;
const SPRITE_PATH =
  "/cdn/assets/startup-v2/optimized/assets/icons-ddec9b9b0b15dc14.svg";
const SPRITE_URL = `${ORIGIN}${SPRITE_PATH}`;
const SPRITE_XML = `<svg xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="accent-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1186ce"/>
      <stop offset="100%" stop-color="#0a4f7a"/>
    </linearGradient>
    <clipPath id="shared-clip">
      <rect x="0" y="0" width="16" height="16" rx="2"/>
    </clipPath>
    <mask id="fade-mask">
      <rect width="16" height="16" fill="#fff"/>
    </mask>
    <g id="inner-glyph">
      <path d="M2 8h12" stroke="currentColor" stroke-width="1.5"/>
    </g>
  </defs>
  <symbol id="codex-icon-sidebar-hidden-light-16" viewBox="0 0 16 16">
    <path d="M2 3h12v10H2z" fill="currentColor" opacity="0.9"/>
  </symbol>
  <symbol id="nested-styled-icon" viewBox="0 0 16 16">
    <g clip-path="url(#shared-clip)" mask="url(#fade-mask)">
      <rect width="16" height="16" fill="url(#accent-grad)"/>
      <use href="#inner-glyph" transform="translate(0 1)"/>
    </g>
  </symbol>
  <symbol id="dup-inner-a" viewBox="0 0 16 16">
    <defs><clipPath id="clip0"><rect width="16" height="16"/></clipPath></defs>
    <path clip-path="url(#clip0)" d="M1 1h14v14H1z" fill="currentColor"/>
  </symbol>
  <symbol id="dup-inner-b" viewBox="0 0 16 16">
    <defs><clipPath id="clip0"><circle cx="8" cy="8" r="7"/></clipPath></defs>
    <circle clip-path="url(#clip0)" cx="8" cy="8" r="6" fill="currentColor"/>
  </symbol>
</svg>`;

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

async function settleQueue(
  session: ReturnType<typeof createPopupSession>,
  maxSteps = 40,
) {
  for (let i = 0; i < maxSteps; i++) {
    await vi.advanceTimersByTimeAsync(150);
    if (session.verificationDiagnostics?.().settled) return;
  }
}

describe("Safe external SVG sprite resolution and diagnostics", () => {
  let dom: JSDOM;

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: PAGE_URL,
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("location", dom.window.location);
    vi.stubGlobal("DOMParser", dom.window.DOMParser);
    vi.stubGlobal("XMLSerializer", dom.window.XMLSerializer);
    vi.stubGlobal("NodeFilter", dom.window.NodeFilter);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("HTMLImageElement", dom.window.HTMLImageElement);
    vi.stubGlobal("HTMLVideoElement", dom.window.HTMLVideoElement);
    vi.stubGlobal("MutationObserver", dom.window.MutationObserver);
    vi.stubGlobal(
      "Image",
      class {
        naturalWidth = 16;
        naturalHeight = 16;
        src = "";
        decode = async () => {};
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it("keeps repeated cumulative SVG observations idempotent before resolving a dynamic ChatGPT-style sprite consumer", async () => {
    const externalSpriteConsumer = (
      name: string,
      includePageGradient = false,
    ) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" aria-label="${name}">${includePageGradient ? '<rect width="16" height="16" fill="url(#page-gradient)"/>' : ""}<use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16" fill="currentColor"/></svg>`;
    const pageGradient =
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="page-gradient"><stop offset="0%" stop-color="#1186ce"/><stop offset="100%" stop-color="#0a4f7a"/></linearGradient></defs></svg>';
    const initialConsumer = externalSpriteConsumer("initial");
    const dynamicConsumer = externalSpriteConsumer("dynamic", true);
    const spriteId = 1;
    const assets = new Map<number, Asset>([
      [
        spriteId,
        {
          id: spriteId,
          format: "svg",
          category: "vector",
          name: "icons.svg",
          size: SPRITE_XML.length,
          readable: true,
          status: "ready",
          sources: ["network"],
        },
      ],
    ]);
    const wakeScheduler = vi.fn(() => []);
    const controller = createPopupSvgSpriteController({
      assets,
      sourceIdentities: new Map(),
      readers: new Map(),
      svgPipelines: new Map(),
      permissionOrigins: new Map(),
      urls: new Map([[SPRITE_URL, spriteId]]),
      observed: new Set([SPRITE_URL]),
      origin: ORIGIN,
      external: true,
      documentUrl: PAGE_URL,
      baseUri: PAGE_URL,
      allocateId: (() => {
        let nextId = 1;
        return () => ++nextId;
      })(),
      setDiscoveryLimitReached: () => {},
      emitAssets: () => {},
      wakeScheduler,
    });

    const firstSnapshot = [pageGradient, initialConsumer];
    expect(controller.registerInlineSvgs(firstSnapshot)).toBe(true);
    const initialAsset = [...assets.values()].find((asset) =>
      asset.svgOriginal?.includes('aria-label="initial"'),
    );
    expect(initialAsset).toBeDefined();
    assets.set(initialAsset!.id, {
      ...initialAsset!,
      status: "source_unavailable",
      svgDependencyStatus: "source_unavailable",
      diagnostic: {
        stage: "reconstruction",
        status: "source_unavailable",
        reason: "sprite_source_unavailable",
      },
    });
    controller.onSpriteSettled(SPRITE_URL, spriteId);
    expect(assets.get(initialAsset!.id)).toMatchObject({
      status: "source_unavailable",
      svgDependencyStatus: "source_unavailable",
    });
    expect(wakeScheduler).toHaveBeenCalledWith([initialAsset!.id]);
    // The live observer returns the current cumulative DOM snapshot, including
    // sources registered on its previous poll.
    expect(
      controller.registerInlineSvgs([...firstSnapshot, dynamicConsumer]),
    ).toBe(true);
    expect(
      [...assets.values()].filter((asset) =>
        asset.svgOriginal?.includes('aria-label="initial"'),
      ),
    ).toHaveLength(1);

    const dynamicAsset = [...assets.values()].find((asset) =>
      asset.svgOriginal?.includes('aria-label="dynamic"'),
    );
    expect(dynamicAsset).toBeDefined();
    await controller.resolveConsumer(
      dynamicAsset!.id,
      async () => ({
        blob: new Blob([SPRITE_XML], { type: "image/svg+xml" }),
      }),
      () => true,
    );

    expect(assets.get(dynamicAsset!.id)).toMatchObject({
      status: "ready",
      svgDependencyStatus: "resolved",
      validationStage: "payload_validated",
    });
    expect(assets.get(dynamicAsset!.id)?.svgReconstructed).toContain(
      "linearGradient",
    );
  });

  it("reconstructs root-relative, relative, absolute, and xlink:href sprite consumers into verified self-contained SVGs", () => {
    const sprite = prepareSpriteDocument(SPRITE_URL, SPRITE_XML);
    const relativeSpriteUrl = `${ORIGIN}/workspace/icons.svg`;
    const relativeSprite = prepareSpriteDocument(relativeSpriteUrl, SPRITE_XML);
    const externalSpriteUrl = "https://cdn.example.test/icons.svg";
    const externalSprite = prepareSpriteDocument(externalSpriteUrl, SPRITE_XML);

    const sprites = new Map([
      [SPRITE_URL, sprite],
      [relativeSpriteUrl, relativeSprite],
      [externalSpriteUrl, externalSprite],
    ]);

    const cases = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16" fill="currentColor"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="./icons.svg#nested-styled-icon" transform="rotate(45)" opacity="0.85"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 16 16"><use href="${externalSpriteUrl}#codex-icon-sidebar-hidden-light-16" stroke="#1186ce"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="16" height="16" viewBox="0 0 16 16"><use xlink:href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16" fill="currentColor"/></svg>`,
    ];

    for (const consumer of cases) {
      const result = reconstructExternalSpriteConsumer({
        source: consumer,
        hint: { color: "rgb(17, 134, 206)", baseUri: PAGE_URL },
        baseUri: PAGE_URL,
        documentUrl: PAGE_URL,
        sprites,
      });
      expect(result.ok, consumer).toBe(true);
      if (!result.ok) continue;
      expect(result.original).toBe(consumer);
      expect(result.code).not.toContain(".svg#");
      expect(result.code).toContain('color="rgb(17, 134, 206)"');
      expect(result.pipeline.status).toBe("ready");
      expect(result.pipeline.diagnostic).toBeUndefined();
      expect(result.pipeline.exportDecision.mode).toBe("original");
      expect(result.pipeline.reconstructedSource).toBe(result.code);
      expect(result.pipeline.originalSource).toBe(consumer);
    }
  });

  it("preserves nested use, gradients, masks, clipPaths, transforms, opacity, and safely renames conflicting/duplicate IDs", () => {
    const spriteA = prepareSpriteDocument(SPRITE_URL, SPRITE_XML);
    const spriteBUrl = `${ORIGIN}/other-icons.svg`;
    const spriteB = prepareSpriteDocument(
      spriteBUrl,
      `<svg xmlns="http://www.w3.org/2000/svg">
        <defs><linearGradient id="accent-grad"><stop stop-color="#ff0000"/></linearGradient></defs>
        <symbol id="badge" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="url(#accent-grad)"/></symbol>
      </svg>`,
    );

    const consumer = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16" viewBox="0 0 32 16">
      <defs>
        <linearGradient id="accent-grad"><stop stop-color="#00ff00"/></linearGradient>
      </defs>
      <rect width="4" height="4" fill="url(#accent-grad)"/>
      <use href="${SPRITE_PATH}#nested-styled-icon" transform="translate(4 0)" opacity="0.75"/>
      <use href="${SPRITE_PATH}#dup-inner-a" x="16"/>
      <use href="${SPRITE_PATH}#dup-inner-b" x="20"/>
      <use href="/other-icons.svg#badge" x="24"/>
    </svg>`;

    const result = reconstructExternalSpriteConsumer({
      source: consumer,
      hint: { color: "rgb(34, 34, 34)", baseUri: PAGE_URL },
      baseUri: PAGE_URL,
      documentUrl: PAGE_URL,
      sprites: new Map([
        [SPRITE_URL, spriteA],
        [spriteBUrl, spriteB],
      ]),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.code).toContain('transform="translate(4 0)"');
    expect(result.code).toContain('opacity="0.75"');
    expect(result.code).toContain("accent-grad__s");
    expect(result.code).toContain("clip0__s");
    expect(result.code).toContain("fade-mask");
    expect(result.code).toContain("shared-clip");
    expect(result.code).toContain("inner-glyph");
    // Ensure all IDs in the reconstructed SVG are unique.
    const doc = new dom.window.DOMParser().parseFromString(
      result.code,
      "image/svg+xml",
    );
    const ids = [...doc.querySelectorAll("[id]")].map((el) =>
      el.getAttribute("id"),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(auditSvgTree(doc.documentElement)).toEqual([]);
  });

  it("distinguishes missing symbols, unsupported external dependencies, budget limits, cycles, and genuine security violations", () => {
    const sprite = prepareSpriteDocument(SPRITE_URL, SPRITE_XML);
    const sprites = new Map([[SPRITE_URL, sprite]]);

    const missing = reconstructExternalSpriteConsumer({
      source: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><use href="${SPRITE_PATH}#does-not-exist"/></svg>`,
      baseUri: PAGE_URL,
      sprites,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.dependencyStatus).toBe("missing_symbol");
      expect(missing.diagnostic.reason).toBe("missing_symbol");
      expect(missing.diagnostic.stage).toBe("reconstruction");
    }

    const noFragment = reconstructExternalSpriteConsumer({
      source: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><use href="${SPRITE_PATH}"/></svg>`,
      baseUri: PAGE_URL,
      sprites,
    });
    expect(noFragment.ok).toBe(false);
    if (!noFragment.ok) {
      expect(noFragment.dependencyStatus).toBe(
        "unsupported_external_dependency",
      );
      expect(noFragment.diagnostic.stage).toBe("reconstruction");
    }

    // Genuine security violations MUST remain security_validation / unsafe_payload.
    const maliciousCases = [
      `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><use href="javascript:alert(1)"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><use href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>`,
      `<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/track.png" width="16" height="16"/><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16"/></svg>`,
      `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16"/></svg>`,
      `<?xml-stylesheet type="text/xsl" href="https://evil.test/a.xsl"?><svg xmlns="http://www.w3.org/2000/svg"><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16"/></svg>`,
    ];

    for (const bad of maliciousCases) {
      const outcome = reconstructExternalSpriteConsumer({
        source: bad,
        baseUri: PAGE_URL,
        sprites,
      });
      expect(outcome.ok, bad).toBe(false);
      if (!outcome.ok) {
        expect(outcome.dependencyStatus, bad).toBe("unsafe_payload");
        expect(outcome.diagnostic.stage, bad).toBe("security_validation");
      }
    }

    // Cyclic sprite is rejected by prepareSpriteDocument.
    expect(() =>
      prepareSpriteDocument(
        `${ORIGIN}/cycle.svg`,
        '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="a"><use href="#b"/></symbol><symbol id="b"><use href="#a"/></symbol></svg>',
      ),
    ).toThrow();

    // Malicious sprite with script is rejected by prepareSpriteDocument.
    expect(() =>
      prepareSpriteDocument(
        `${ORIGIN}/xss.svg`,
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><symbol id="a"><path d="M0 0h1"/></symbol></svg>',
      ),
    ).toThrow();

    // Excessive expansion (billion-laughs style SVG use chain) is rejected.
    const chain = [
      '<symbol id="s0"><path d="M0 0h1"/></symbol>',
      ...Array.from(
        { length: 16 },
        (_, i) =>
          `<symbol id="s${i + 1}">${`<use href="#s${i}"/>`.repeat(3)}</symbol>`,
      ),
    ].join("");
    expect(() =>
      prepareSpriteDocument(
        `${ORIGIN}/bomb.svg`,
        `<svg xmlns="http://www.w3.org/2000/svg">${chain}</svg>`,
      ),
    ).toThrow();
  });

  it("analyzes baseUri correctly and keeps same-doc vs external classification accurate", () => {
    const doc = new dom.window.DOMParser().parseFromString(
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><use href="./icons.svg#a"/></svg>`,
      "image/svg+xml",
    );
    const analysis = analyzeExternalSvgDependencies(
      doc.documentElement,
      `${ORIGIN}/sub/dir/page.html`,
      `${ORIGIN}/sub/dir/page.html`,
    );
    expect(analysis.kind).toBe("external_sprite_consumer");
    expect(analysis.refs).toEqual([
      {
        canonicalUrl: `${ORIGIN}/sub/dir/icons.svg`,
        fragmentId: "a",
        rawHref: "./icons.svg#a",
      },
    ]);

    // Resolving identical inline SVGs deduplicates repeats while keeping distinct variants.
    const consumer = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16" fill="currentColor"/></svg>`;
    const resolved = resolveInlineSvgs(
      [consumer, consumer, consumer],
      [
        { color: "rgb(0, 0, 0)", baseUri: PAGE_URL },
        { color: "rgb(0, 0, 0)", baseUri: PAGE_URL },
        { color: "rgb(17, 134, 206)", baseUri: PAGE_URL },
      ],
      { baseUri: PAGE_URL, documentUrl: PAGE_URL },
    );
    expect(resolved).toHaveLength(2);
    expect(resolved[0]?.dependencyStatus).toBe("awaiting_dependency");
    expect(resolved[1]?.dependencyStatus).toBe("awaiting_dependency");
  });

  it("discovers dynamic SVG insertion, modified use href, data URLs, and same-origin blob URLs in quickObserver", async () => {
    vi.useFakeTimers();
    const blobUrl = `blob:${ORIGIN}/12345678-1234-1234-1234-1234567890ab`;
    const dataUrl =
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    expect(quickObserver("start", ORIGIN)).toBe(true);

    const imgData = document.createElement("img");
    imgData.setAttribute("src", dataUrl);
    document.body.append(imgData);

    const imgBlob = document.createElement("img");
    imgBlob.setAttribute("src", blobUrl);
    document.body.append(imgBlob);

    const svgEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svgEl.setAttribute("width", "16");
    svgEl.setAttribute("height", "16");
    const useEl = document.createElementNS("http://www.w3.org/2000/svg", "use");
    useEl.setAttribute(
      "href",
      `${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16`,
    );
    svgEl.append(useEl);
    document.body.append(svgEl);

    await vi.advanceTimersByTimeAsync(1100);

    const snap1 = quickMediaSnapshot(ORIGIN);
    expect(snap1?.urls.map((u) => u.url)).toEqual(
      expect.arrayContaining([SPRITE_URL, dataUrl, blobUrl]),
    );
    expect(snap1?.svgs?.length).toBeGreaterThanOrEqual(1);

    // Mutate existing <use href> to point to a second sprite.
    useEl.setAttribute("href", "/assets/icons-v2.svg#star");
    await vi.advanceTimersByTimeAsync(1100);
    const snap2 = quickMediaSnapshot(ORIGIN);
    expect(snap2?.urls.map((u) => u.url)).toContain(
      `${ORIGIN}/assets/icons-v2.svg`,
    );
    expect(snap2?.svgs?.some((s) => s.includes("icons-v2.svg#star"))).toBe(
      true,
    );

    quickObserver("stop", ORIGIN);
  });

  it("deduplicates identical live SVG sources while preserving genuine duplicate-ID ambiguity", async () => {
    vi.useFakeTimers();
    expect(quickObserver("start", ORIGIN)).toBe(true);

    const first = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    first.innerHTML =
      '<defs><linearGradient id="shared"><stop stop-color="#111"/></linearGradient></defs>';
    document.body.append(first);
    await vi.advanceTimersByTimeAsync(1100);
    const firstSnapshot = quickMediaSnapshot(ORIGIN);
    expect(firstSnapshot?.svgs).toHaveLength(1);
    expect(firstSnapshot?.svgs?.[0]).toContain('id="shared"');

    const duplicate = first.cloneNode(true) as SVGSVGElement;
    document.body.append(duplicate);
    await vi.advanceTimersByTimeAsync(1100);
    const duplicateSnapshot = quickMediaSnapshot(ORIGIN);
    expect(duplicateSnapshot?.svgs).toHaveLength(1);
    expect(duplicateSnapshot?.svgAmbiguousIds).toContain("shared");
    expect(
      collectInlineSvgGlobalIds(duplicateSnapshot?.svgs ?? []).get("shared"),
    ).toBeDefined();

    first.querySelector("linearGradient")?.setAttribute("id", "updated");
    duplicate.remove();
    await vi.advanceTimersByTimeAsync(1100);
    const modifiedSnapshot = quickMediaSnapshot(ORIGIN);
    expect(modifiedSnapshot?.svgs).toHaveLength(1);
    expect(modifiedSnapshot?.svgs?.[0]).toContain('id="updated"');
    expect(modifiedSnapshot?.svgs?.[0]).not.toContain('id="shared"');
    expect(modifiedSnapshot?.svgAmbiguousIds).not.toContain("shared");

    quickObserver("stop", ORIGIN);
  });

  it("collects baseUri on inline SVGs and deduplicates repeated identical consumers in collectDocumentAssets", () => {
    const pageDom = new JSDOM(
      `<!doctype html><html><head><base href="${ORIGIN}/nested/"></head><body>
        ${Array.from(
          { length: 5 },
          () =>
            '<svg width="16" height="16" viewBox="0 0 16 16"><use href="./icons.svg#a" fill="currentColor"/></svg>',
        ).join("")}
        <svg width="16" height="16" viewBox="0 0 16 16"><use href="./icons.svg#b" fill="currentColor"/></svg>
      </body></html>`,
      { url: PAGE_URL },
    );
    vi.stubGlobal("document", pageDom.window.document);
    vi.stubGlobal("location", pageDom.window.location);
    vi.stubGlobal("NodeFilter", pageDom.window.NodeFilter);
    vi.stubGlobal("XMLSerializer", pageDom.window.XMLSerializer);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.stubGlobal("performance", {
      getEntriesByType: () => [],
      now: () => 0,
      timeOrigin: 1,
    });
    vi.stubGlobal("getComputedStyle", () => ({
      color: "rgb(17, 134, 206)",
      fill: "rgb(0, 0, 0)",
      stroke: "none",
      backgroundImage: "none",
      maskImage: "none",
      listStyleImage: "none",
      borderImageSource: "none",
      content: "normal",
      getPropertyValue: () => "",
    }));
    try {
      const snap = collectDocumentAssets(
        [...SVG_VISUAL_PROPERTIES],
        DOM_SCAN_LIMITS,
      );
      // 5 identical icons deduplicated to 1 + 1 distinct icon = 2
      expect(snap.svgs).toHaveLength(2);
      expect(snap.svgHints[0]?.baseUri).toBe(`${ORIGIN}/nested/`);
      expect(snap.urls.map((u) => u.url)).toContain(
        `${ORIGIN}/nested/icons.svg`,
      );
    } finally {
      pageDom.window.close();
    }
  });

  it("auto-verifies shared sprite once for multiple consumers, cross-origin CORS & host-grant sprites, missing symbol, restricted 403, and unsafe SVG without mounting cards", async () => {
    vi.useFakeTimers();
    const generation = "b".repeat(32);
    const corsSpriteUrl = "https://cors.cdn.test/sprite.svg";
    const blockedSpriteUrl = "https://priv.cdn.test/sprite.svg";
    const restrictedSpriteUrl = `${ORIGIN}/forbidden-sprite.svg`;
    const unsafeSpriteUrl = `${ORIGIN}/unsafe-sprite.svg`;
    const grantedPatterns = new Set<string>();

    const consumerMain = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16" fill="currentColor"/></svg>`;
    const consumerSecond = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${SPRITE_PATH}#nested-styled-icon"/></svg>`;
    const consumerMissing = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${SPRITE_PATH}#missing-id"/></svg>`;
    const consumerCors = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${corsSpriteUrl}#codex-icon-sidebar-hidden-light-16"/></svg>`;
    const consumerPriv = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${blockedSpriteUrl}#codex-icon-sidebar-hidden-light-16"/></svg>`;
    const consumerForbidden = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${restrictedSpriteUrl}#codex-icon-sidebar-hidden-light-16"/></svg>`;
    const consumerUnsafeSprite = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${unsafeSpriteUrl}#codex-icon-sidebar-hidden-light-16"/></svg>`;
    const consumerScript = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script><use href="${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16"/></svg>`;

    const spriteFetchCounts = new Map<string, number>();

    vi.stubGlobal("fetch", async (url: string) => {
      spriteFetchCounts.set(url, (spriteFetchCounts.get(url) ?? 0) + 1);
      if (
        url === blockedSpriteUrl &&
        grantedPatterns.has("https://priv.cdn.test/*")
      ) {
        return new Response(SPRITE_XML, {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }
      return new Response(null, { status: 403 });
    });

    const executeMock = vi.fn(
      async (details: { func?: { name?: string }; args?: unknown[] }) => {
        const fnName = details.func?.name;
        if (fnName === "collectDocumentAssets") {
          return [
            {
              frameId: 0,
              documentId: "doc-sprite-1",
              result: {
                origin: ORIGIN,
                href: PAGE_URL,
                generation,
                urls: [
                  { url: SPRITE_URL, source: "dom" },
                  { url: corsSpriteUrl, source: "dom" },
                  { url: blockedSpriteUrl, source: "dom" },
                  { url: restrictedSpriteUrl, source: "dom" },
                  { url: unsafeSpriteUrl, source: "dom" },
                ],
                svgs: [
                  consumerMain,
                  consumerSecond,
                  consumerMissing,
                  consumerCors,
                  consumerPriv,
                  consumerForbidden,
                  consumerUnsafeSprite,
                  consumerScript,
                ],
                svgHints: [
                  { color: "rgb(17, 134, 206)", baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                  { baseUri: PAGE_URL },
                ],
              },
            },
          ];
        }
        if (fnName === "quickDocumentIdentity") {
          return [
            {
              frameId: 0,
              documentId: "doc-sprite-1",
              result: { generation, href: PAGE_URL },
            },
          ];
        }
        if (fnName === "quickMediaSnapshot") {
          return [
            {
              result: {
                origin: ORIGIN,
                href: PAGE_URL,
                generation,
                urls: [],
                media: [],
              },
            },
          ];
        }
        if (fnName === "readObservedResource") {
          const targetUrl = String(details.args?.[0] ?? "");
          spriteFetchCounts.set(
            targetUrl,
            (spriteFetchCounts.get(targetUrl) ?? 0) + 1,
          );
          if (targetUrl === SPRITE_URL || targetUrl === corsSpriteUrl) {
            return [
              {
                result: {
                  mime: "image/svg+xml",
                  body: b64(SPRITE_XML),
                  status: 200,
                  size: SPRITE_XML.length,
                },
              },
            ];
          }
          if (targetUrl === blockedSpriteUrl) {
            return [
              {
                result: {
                  failed: true,
                  reason: "fetch_failed_or_blocked",
                },
              },
            ];
          }
          if (targetUrl === restrictedSpriteUrl) {
            return [
              {
                result: {
                  failed: true,
                  reason: "http_status_403",
                  status: 403,
                },
              },
            ];
          }
          if (targetUrl === unsafeSpriteUrl) {
            const badSvg =
              '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><symbol id="codex-icon-sidebar-hidden-light-16"><path d="M0 0h1"/></symbol></svg>';
            return [
              {
                result: {
                  mime: "image/svg+xml",
                  body: b64(badSvg),
                  status: 200,
                  size: badSvg.length,
                },
              },
            ];
          }
        }
        return [{ result: null }];
      },
    );

    vi.stubGlobal("chrome", {
      tabs: {
        query: vi.fn(async () => [{ id: 42, url: PAGE_URL, windowId: 7 }]),
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      scripting: { executeScript: executeMock },
      storage: {
        session: {
          get: vi.fn(async () => ({ [detectionKey(42)]: ORIGIN })),
        },
      },
      permissions: {
        contains: vi.fn(async ({ origins }: { origins?: string[] }) =>
          Boolean(origins?.[0] && grantedPatterns.has(origins[0])),
        ),
        getAll: vi.fn(async () => ({ origins: [...grantedPatterns] })),
      },
    });

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });

    try {
      await session.inspect(true, 42);
      await settleQueue(session);

      const assets = state?.assets ?? [];
      const findByOriginal = (needle: string): Asset | undefined =>
        assets.find((a) => a.svgOriginal?.includes(needle));

      const mainIcon = findByOriginal(
        `${SPRITE_PATH}#codex-icon-sidebar-hidden-light-16`,
      );
      const nestedIcon = findByOriginal(`${SPRITE_PATH}#nested-styled-icon`);
      const missingIcon = findByOriginal(`${SPRITE_PATH}#missing-id`);
      const corsIcon = findByOriginal(`${corsSpriteUrl}#codex-icon`);
      const privIcon = findByOriginal(`${blockedSpriteUrl}#codex-icon`);
      const forbiddenIcon = findByOriginal(`${restrictedSpriteUrl}#codex-icon`);
      const unsafeSpriteIcon = findByOriginal(`${unsafeSpriteUrl}#codex-icon`);
      const scriptConsumer = assets.find(
        (a) =>
          a.sources.includes("inline") &&
          !a.svgOriginal &&
          a.diagnostic?.stage === "security_validation",
      );

      // 1. Same-origin & CORS consumers are reconstructed & verified automatically!
      expect(mainIcon).toBeDefined();
      expect(assetTrust(mainIcon!)).toBe("verified");
      expect(canShowAssetInSafeMode(mainIcon!)).toBe(true);
      expect(mainIcon?.svgDependencyStatus).toBe("resolved");
      expect(mainIcon?.svgOriginalSafe).toBe(false);
      expect(mainIcon?.svgReconstructed).toContain(
        "codex-icon-sidebar-hidden-light-16",
      );
      expect(mainIcon?.svgReconstructed).not.toContain(SPRITE_PATH);
      expect(mainIcon?.svgOriginal).toContain(SPRITE_PATH);

      expect(nestedIcon).toBeDefined();
      expect(assetTrust(nestedIcon!)).toBe("verified");
      expect(canShowAssetInSafeMode(nestedIcon!)).toBe(true);

      expect(corsIcon).toBeDefined();
      expect(assetTrust(corsIcon!)).toBe("verified");
      expect(canShowAssetInSafeMode(corsIcon!)).toBe(true);

      // 2. Shared sprite was requested ONLY ONCE for multiple consumers (0 duplicate acquisitions)!
      expect(spriteFetchCounts.get(SPRITE_URL)).toBe(1);
      expect(spriteFetchCounts.get(corsSpriteUrl)).toBe(1);
      const diag1 = session.verificationDiagnostics?.();
      expect(diag1?.duplicateAcquisitions).toBe(0);

      // 3. Missing symbol is unverified (NOT unsafe) and blocked from unsafe preview/export.
      expect(missingIcon).toBeDefined();
      expect(assetTrust(missingIcon!)).toBe("unverified");
      expect(missingIcon?.svgDependencyStatus).toBe("missing_symbol");
      expect(trustReason(missingIcon!)).toBe("trustSvgMissingSymbolReason");
      expect(isDownloadBlockedByPolicy(missingIcon!)).toBe(true);

      // 4. Restricted 403 sprite -> source_unavailable (NOT unsafe) and blocked.
      expect(forbiddenIcon).toBeDefined();
      expect(assetTrust(forbiddenIcon!)).toBe("unverified");
      expect(forbiddenIcon?.svgDependencyStatus).toBe("source_unavailable");
      expect(isDownloadBlockedByPolicy(forbiddenIcon!)).toBe(true);

      // 5. Malicious sprite and script consumer remain Unsafe!
      expect(unsafeSpriteIcon).toBeDefined();
      expect(assetTrust(unsafeSpriteIcon!)).toBe("unsafe");
      expect(unsafeSpriteIcon?.svgDependencyStatus).toBe("unsafe_payload");
      expect(scriptConsumer).toBeDefined();
      expect(assetTrust(scriptConsumer!)).toBe("unsafe");

      // 6. Cross-origin non-CORS sprite consumer is permission_required (NOT unsafe).
      expect(privIcon).toBeDefined();
      expect(assetTrust(privIcon!)).toBe("unverified");
      expect(privIcon?.svgDependencyStatus).toBe("permission_required");
      expect(privIcon?.acquisitionState).toBe("permission_required");
      expect(session.permissionOrigin(privIcon!)).toBe(
        "https://priv.cdn.test/*",
      );

      // 7. Export reconstructed SVG preserves reconstructed mode & self-contained output.
      const exported = await prepareAssetExport(
        mainIcon!,
        (a) => session.read(a),
        (a) => session.inspectSvg(a),
      );
      expect(exported.mode).toBe("reconstructed");
      expect(exported.filename).toContain(".reconstructed.svg");
      expect(await exported.blob.text()).not.toContain(SPRITE_PATH);

      // 8. Grant host permission -> sprite AND dependent consumer automatically reverify!
      grantedPatterns.add("https://priv.cdn.test/*");
      vi.stubGlobal("location", { origin: "chrome-extension://test-ext" });
      await session.reverifyHost("https://priv.cdn.test/*");
      await settleQueue(session);

      const privAfter = (state?.assets ?? []).find(
        (a) => a.id === privIcon!.id,
      );
      expect(privAfter).toBeDefined();
      expect(assetTrust(privAfter!)).toBe("verified");
      expect(canShowAssetInSafeMode(privAfter!)).toBe(true);
      expect(privAfter?.svgDependencyStatus).toBe("resolved");
      // Sprite was fetched once via page_cors (failed) and once via extension_host (succeeded).
      expect(spriteFetchCounts.get(blockedSpriteUrl)).toBe(2);
    } finally {
      session.dispose();
    }
  });
});
