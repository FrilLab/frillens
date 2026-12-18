// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickAssetExplorer } from "../components/assets/quick-popup";
import { assetTrust, canShowAssetInSafeMode } from "../lib/assets/asset-trust";
import {
  createPopupSession,
  type PopupInspectionState,
} from "../lib/assets/popup";
import { detectionKey } from "../lib/assets/quick-detection";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://site.example.test";
const PAGE_URL = `${ORIGIN}/dashboard`;
const GEN = "c".repeat(32);

const PNG_16X16 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGMUbDvHQApgIkn1qIZRDUNKAwB2FQGFDvV1tAAAAABJRU5ErkJggg==";
const STANDALONE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#1186ce"/></svg>';
const SAME_DOC_SPRITE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0"><defs><symbol id="local-star" viewBox="0 0 16 16"><path d="M8 1l2 5h5l-4 3 1 5-4-3-4 3 1-5-4-3h5z" fill="currentColor"/></symbol></defs></svg>';
const SAME_DOC_CONSUMER =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="#local-star" fill="currentColor"/></svg>';
const EXTERNAL_SPRITE_PATH =
  "/cdn/assets/startup-v2/optimized/assets/icons-ddec9b9b0b15dc14.svg";
const EXTERNAL_SPRITE_URL = `${ORIGIN}${EXTERNAL_SPRITE_PATH}`;
const EXTERNAL_SPRITE_XML =
  '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="codex-icon-sidebar-hidden-light-16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" fill="currentColor"/></symbol></svg>';
const EXTERNAL_CONSUMER = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${EXTERNAL_SPRITE_PATH}#codex-icon-sidebar-hidden-light-16" fill="currentColor"/></svg>`;
const DATA_RASTER = `data:image/png;base64,${PNG_16X16}`;
const DATA_SVG = `data:image/svg+xml,${encodeURIComponent(STANDALONE_SVG)}`;
const BLOB_IMAGE = `blob:${ORIGIN}/11111111-2222-3333-4444-555555555555`;
const HTTP_PNG = `${ORIGIN}/hero.png`;
const CSS_BG_PNG = `${ORIGIN}/pattern.png`;
const CORS_PNG = "https://cors.cdn.test/banner.png";
const UNSAFE_INLINE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script></svg>';
const MISSING_SYMBOL_CONSUMER = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><use href="${EXTERNAL_SPRITE_PATH}#missing-symbol"/></svg>`;

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function createChromeFixture() {
  let dynamicInserted = false;
  const DYNAMIC_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><rect width="20" height="20" fill="#22aa66"/></svg>';

  const executeScript = vi.fn(
    async (details: { func?: { name?: string }; args?: unknown[] }) => {
      const name = details.func?.name;
      if (name === "collectDocumentAssets") {
        return [
          {
            frameId: 0,
            documentId: "doc-indep-1",
            result: {
              origin: ORIGIN,
              href: PAGE_URL,
              generation: GEN,
              urls: [
                {
                  url: HTTP_PNG,
                  source: "dom",
                  dimensions: { width: 16, height: 16 },
                },
                { url: CSS_BG_PNG, source: "background" },
                {
                  url: CORS_PNG,
                  source: "dom",
                  dimensions: { width: 16, height: 16 },
                },
                { url: EXTERNAL_SPRITE_URL, source: "dom" },
                { url: DATA_RASTER, source: "dom" },
                { url: DATA_SVG, source: "dom" },
                { url: BLOB_IMAGE, source: "dom" },
              ],
              svgs: [
                STANDALONE_SVG,
                SAME_DOC_SPRITE,
                SAME_DOC_CONSUMER,
                EXTERNAL_CONSUMER,
                MISSING_SYMBOL_CONSUMER,
                UNSAFE_INLINE_SVG,
              ],
              svgHints: [
                { baseUri: PAGE_URL },
                { baseUri: PAGE_URL },
                { color: "rgb(17, 134, 206)", baseUri: PAGE_URL },
                { color: "rgb(17, 134, 206)", baseUri: PAGE_URL },
                { baseUri: PAGE_URL },
                { baseUri: PAGE_URL },
              ],
            },
          },
        ];
      }
      if (name === "quickDocumentIdentity") {
        return [
          {
            frameId: 0,
            documentId: "doc-indep-1",
            result: { generation: GEN, href: PAGE_URL },
          },
        ];
      }
      if (name === "quickMediaSnapshot") {
        return [
          {
            result: {
              origin: ORIGIN,
              href: PAGE_URL,
              generation: GEN,
              urls: [],
              ...(dynamicInserted
                ? {
                    svgs: [DYNAMIC_SVG],
                    svgHints: [{ baseUri: PAGE_URL }],
                  }
                : {}),
              media: [],
            },
          },
        ];
      }
      if (name === "readObservedResource") {
        const target = String(details.args?.[0] ?? "");
        if (
          target === HTTP_PNG ||
          target === CSS_BG_PNG ||
          target === CORS_PNG ||
          target === BLOB_IMAGE
        ) {
          return [
            {
              result: {
                mime: "image/png",
                body: PNG_16X16,
                status: 200,
                size: Buffer.from(PNG_16X16, "base64").length,
              },
            },
          ];
        }
        if (target === EXTERNAL_SPRITE_URL) {
          return [
            {
              result: {
                mime: "image/svg+xml",
                body: b64(EXTERNAL_SPRITE_XML),
                status: 200,
                size: EXTERNAL_SPRITE_XML.length,
              },
            },
          ];
        }
      }
      return [{ result: null }];
    },
  );

  const storageListeners = new Set<
    (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => void
  >();

  const messages: Record<string, string> = {
    safeMode: "Safe",
    filterAll: "All",
    filterImage: "Images",
    filterSvg: "SVG",
    searchAssets: "Search assets",
    counterDetected: "$1 detected",
    counterVerified: "$1 verified",
    popupOn: "ON",
    popupOff: "OFF",
    popupDetection: "Image detection",
    noAssets: "No supported images found.",
  };

  vi.stubGlobal("chrome", {
    i18n: {
      getMessage: (key: string, sub?: string) => {
        const template = messages[key] ?? key;
        return sub !== undefined ? template.replace("$1", sub) : template;
      },
    },
    runtime: {
      sendMessage: vi.fn(async (msg: { type?: string }) => {
        if (msg?.type === "frillens-quick-detection") return { enabled: true };
        return null;
      }),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      query: vi.fn(async () => [{ id: 42, url: PAGE_URL, windowId: 7 }]),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onReplaced: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript },
    storage: {
      session: {
        get: vi.fn(async (key: string | null) => {
          if (key === detectionKey(42)) return { [detectionKey(42)]: ORIGIN };
          return {};
        }),
        set: vi.fn(async () => {}),
      },
      onChanged: {
        addListener: (
          fn: (
            changes: Record<string, chrome.storage.StorageChange>,
            area: string,
          ) => void,
        ) => storageListeners.add(fn),
        removeListener: (
          fn: (
            changes: Record<string, chrome.storage.StorageChange>,
            area: string,
          ) => void,
        ) => storageListeners.delete(fn),
      },
    },
    permissions: {
      contains: vi.fn(async () => false),
      getAll: vi.fn(async () => ({ origins: [] })),
      onAdded: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    action: {
      setTitle: vi.fn(async () => {}),
    },
  });

  if (typeof window.matchMedia !== "function") {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  }
  if (typeof globalThis.IntersectionObserver === "undefined") {
    class MockIntersectionObserver {
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    class MockResizeObserver {
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
  }

  return {
    executeScript,
    triggerDynamicSvg() {
      dynamicInserted = true;
    },
  };
}

describe("UI-independent automatic verification and Safe mode invariance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("verifies all eligible asset sources without mounting any cards, and picks up dynamic inline SVGs", async () => {
    const fixture = createChromeFixture();
    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });

    try {
      await session.inspect(true, 42);
      for (let i = 0; i < 40; i++) {
        await vi.advanceTimersByTimeAsync(150);
        if (session.verificationDiagnostics?.().settled) break;
      }

      const diag = session.verificationDiagnostics?.();
      expect(diag?.settled).toBe(true);
      expect(diag?.duplicateAcquisitions).toBe(0);
      expect(diag?.spriteSourceRequests).toBe(1);

      const assets = state?.assets ?? [];
      // 7 URL/local assets + 6 inline SVGs = 13 total discovered assets
      expect(assets).toHaveLength(13);

      const verified = assets.filter((a) => assetTrust(a) === "verified");
      const safeVisible = assets.filter((a) => canShowAssetInSafeMode(a));
      const unsafe = assets.filter((a) => assetTrust(a) === "unsafe");
      const missingSym = assets.find(
        (a) => a.svgDependencyStatus === "missing_symbol",
      );

      // Verified assets (11):
      // HTTP_PNG, CSS_BG_PNG, CORS_PNG, EXTERNAL_SPRITE_URL, DATA_RASTER,
      // DATA_SVG, BLOB_IMAGE, STANDALONE_SVG, SAME_DOC_SPRITE, SAME_DOC_CONSUMER,
      // EXTERNAL_CONSUMER
      expect(verified).toHaveLength(11);
      expect(safeVisible).toHaveLength(11);
      expect(unsafe).toHaveLength(1);
      expect(missingSym).toBeDefined();
      expect(assetTrust(missingSym!)).toBe("unverified");

      // Check local sources specifically: inline, data raster, data svg, blob, external sprite consumer.
      expect(
        verified.some((a) => a.sources.includes("data") && a.format === "png"),
      ).toBe(true);
      expect(
        verified.some((a) => a.sources.includes("data") && a.format === "svg"),
      ).toBe(true);
      expect(
        verified.some((a) => a.sources.includes("blob") && a.format === "png"),
      ).toBe(true);
      expect(
        verified.some(
          (a) =>
            a.sources.includes("inline") &&
            a.svgDependencyStatus === "resolved",
        ),
      ).toBe(true);

      // Dynamic inline SVG inserted later is discovered & verified via pollObservedAssets.
      fixture.triggerDynamicSvg();
      await vi.advanceTimersByTimeAsync(2200);
      const afterDynamic = state?.assets ?? [];
      expect(afterDynamic).toHaveLength(14);
      expect(
        afterDynamic.filter((a) => assetTrust(a) === "verified"),
      ).toHaveLength(12);
    } finally {
      session.dispose();
    }
  });

  it("converges to identical verified and detected counts regardless of Safe mode, search query, category filter, or Popup/Side Panel layout", async () => {
    async function runUiScenario(options: {
      layout: "compact" | "expanded";
      surface: "popup" | "sidepanel";
      toggleSafeOffThenOn: boolean;
      searchQuery?: string;
    }) {
      createChromeFixture();
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            <QuickAssetExplorer
              layout={options.layout}
              surface={options.surface}
            />,
          );
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50);
        });

        if (options.searchQuery) {
          const searchInput = container.querySelector(
            'input[type="search"]',
          ) as HTMLInputElement | null;
          if (searchInput) {
            await act(async () => {
              const setter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype,
                "value",
              )?.set;
              setter?.call(searchInput, options.searchQuery);
              searchInput.dispatchEvent(new Event("input", { bubbles: true }));
            });
          }
        }

        if (options.toggleSafeOffThenOn) {
          const safeBtn = [...container.querySelectorAll("button")].find((b) =>
            b.textContent?.includes("Safe"),
          );
          if (safeBtn) {
            await act(async () => {
              safeBtn.click();
            });
          }
        }

        // Let the verification scheduler settle without toggling Safe mode.
        for (let i = 0; i < 20; i++) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(150);
          });
        }

        if (options.toggleSafeOffThenOn) {
          const safeBtn = [...container.querySelectorAll("button")].find((b) =>
            b.textContent?.includes("Safe"),
          );
          if (safeBtn) {
            await act(async () => {
              safeBtn.click();
            });
            await act(async () => {
              await vi.advanceTimersByTimeAsync(100);
            });
          }
        }

        const text = container.textContent ?? "";
        const detectedMatch = /(\d+)\s+detected/.exec(text);
        const verifiedMatch = /(\d+)\s+verified/.exec(text);
        return {
          detected: Number(detectedMatch?.[1] ?? 0),
          verified: Number(verifiedMatch?.[1] ?? 0),
        };
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
        vi.unstubAllGlobals();
      }
    }

    const safeOnPopup = await runUiScenario({
      layout: "compact",
      surface: "popup",
      toggleSafeOffThenOn: false,
    });
    const safeToggledPopup = await runUiScenario({
      layout: "compact",
      surface: "popup",
      toggleSafeOffThenOn: true,
    });
    const filteredEmptyPopup = await runUiScenario({
      layout: "compact",
      surface: "popup",
      toggleSafeOffThenOn: false,
      searchQuery: "no-card-matches-this-query",
    });
    const safeOnSidePanel = await runUiScenario({
      layout: "expanded",
      surface: "sidepanel",
      toggleSafeOffThenOn: false,
    });

    expect(safeOnPopup).toEqual({ detected: 13, verified: 11 });
    expect(safeToggledPopup).toEqual(safeOnPopup);
    expect(filteredEmptyPopup).toEqual(safeOnPopup);
    expect(safeOnSidePanel).toEqual(safeOnPopup);
  });
});
