// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssetSummaryStrip } from "../components/assets/host-access-panel";
import { QuickAssetExplorer } from "../components/assets/quick-popup";
import { assetTrust, canShowAssetInSafeMode } from "../lib/assets/asset-trust";
import { summarizeAssetCounts } from "../lib/assets/host-access";
import {
  createPopupSession,
  type PopupInspectionState,
} from "../lib/assets/popup";
import { detectionKey } from "../lib/assets/quick-detection";
import { hostPermissionPattern } from "../lib/runtime/http-url";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PNG_16X16 =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGMUbDvHQApgIkn1qIZRDUNKAwB2FQGFDvV1tAAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_16X16, "base64");
const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#1186ce"/></svg>';
const UNSAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><script>alert(1)</script><rect width="16" height="16" onclick="alert(1)"/></svg>';

const PAGE_ORIGIN = "https://wiki.example.test";
const PAGE_URL = `${PAGE_ORIGIN}/article`;
const GEN_1 = "1".repeat(32);

interface MockServerEntry {
  cors: boolean;
  status?: number;
  mime?: string;
  body?: Uint8Array | string;
  timeout?: boolean;
  redirect?: boolean;
  networkError?: boolean;
  failOnce?: boolean;
}

function setupMultiOriginChrome(entries: Map<string, MockServerEntry>) {
  const grantedOrigins = new Set<string>();
  const addedListeners = new Set<(p: chrome.permissions.Permissions) => void>();
  const removedListeners = new Set<
    (p: chrome.permissions.Permissions) => void
  >();
  const storageListeners = new Set<
    (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => void
  >();
  const tabUpdatedListeners = new Set<
    (tabId: number, info: chrome.tabs.OnUpdatedInfo) => void
  >();
  const storage = new Map<string, unknown>([[detectionKey(42), PAGE_ORIGIN]]);
  let activeUrl = PAGE_URL;
  let activeGeneration = GEN_1;
  let activeDocId = "doc-multi-1";
  let requestOutcome: "grant" | "deny" = "grant";
  const fetchCounts = new Map<string, number>();
  const failOnceUsed = new Set<string>();
  let executeScanCount = 0;

  function serveResource(url: string, viaExtensionHost: boolean) {
    fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
    const entry = entries.get(url);
    if (!entry) return { failed: true, reason: "http_status_404", status: 404 };
    if (entry.failOnce && !failOnceUsed.has(url)) {
      failOnceUsed.add(url);
      return { failed: true, reason: "request_timeout" };
    }
    if (entry.timeout) return { failed: true, reason: "request_timeout" };
    if (entry.redirect) {
      return {
        failed: true,
        reason: "redirect_requires_observed_destination",
      };
    }
    if (entry.networkError) {
      return { failed: true, reason: "fetch_failed_or_blocked" };
    }
    const sameOrigin = new URL(url).origin === PAGE_ORIGIN;
    if (!sameOrigin && !entry.cors && !viaExtensionHost) {
      return { failed: true, reason: "fetch_failed_or_blocked" };
    }
    if (entry.status && entry.status >= 400) {
      return {
        failed: true,
        reason: `http_status_${entry.status}`,
        status: entry.status,
      };
    }
    const bytes =
      typeof entry.body === "string"
        ? Buffer.from(entry.body, "utf8")
        : Buffer.from(entry.body ?? PNG_BYTES);
    return {
      mime: entry.mime ?? "image/png",
      body: bytes.toString("base64"),
      status: entry.status ?? 200,
      size: bytes.length,
    };
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    const pattern = hostPermissionPattern(url);
    const hasGrant = Boolean(pattern && grantedOrigins.has(pattern));
    const result = serveResource(url, hasGrant);
    if (result.failed) {
      if (result.reason === "redirect_requires_observed_destination") {
        return new Response(null, { status: 302 });
      }
      if (result.status) {
        return new Response("denied", {
          status: result.status,
          headers: { "content-type": "text/plain" },
        });
      }
      throw new TypeError("Failed to fetch");
    }
    return new Response(Buffer.from(result.body ?? "", "base64"), {
      status: result.status ?? 200,
      headers: { "content-type": result.mime ?? "image/png" },
    });
  });

  const executeScript = vi.fn(
    async ({ args }: { func: { name?: string }; args?: unknown[] }) => {
      if (args?.length === 1 && typeof args[0] === "string") {
        return [
          {
            frameId: 0,
            documentId: activeDocId,
            result: {
              origin: new URL(activeUrl).origin,
              href: activeUrl,
              generation: activeGeneration,
            },
          },
        ];
      }
      if (
        args?.length === 2 &&
        typeof args[0] === "string" &&
        Array.isArray(args[1])
      ) {
        return [
          {
            frameId: 0,
            documentId: activeDocId,
            result: {
              origin: new URL(activeUrl).origin,
              href: activeUrl,
              generation: activeGeneration,
              urls: [],
            },
          },
        ];
      }
      if (args && args.length >= 6) {
        executeScanCount += 1;
        return [
          {
            frameId: 0,
            documentId: activeDocId,
            result: {
              origin: new URL(activeUrl).origin,
              href: activeUrl,
              generation: activeGeneration,
              urls: [...entries.keys()].map((url) => ({
                url,
                source: "dom",
                dimensions: { width: 16, height: 16 },
              })),
            },
          },
        ];
      }
      if (args && typeof args[0] === "string") {
        return [{ result: serveResource(args[0], false) }];
      }
      return [{ result: null }];
    },
  );

  const permissionsRequest = vi.fn(
    (req: { origins?: string[] }): Promise<boolean> => {
      const origins = req.origins ?? [];
      if (requestOutcome === "grant") {
        for (const origin of origins) grantedOrigins.add(origin);
        for (const fn of addedListeners) fn({ origins });
        return Promise.resolve(true);
      }
      return Promise.resolve(false);
    },
  );

  const permissionsRemove = vi.fn(async (req: { origins?: string[] }) => {
    const origins = req.origins ?? [];
    for (const origin of origins) grantedOrigins.delete(origin);
    for (const fn of removedListeners) fn({ origins });
    return true;
  });

  const chromeMock = {
    i18n: {
      getMessage: (key: string, sub?: string | string[]) => {
        const value = Array.isArray(sub) ? sub[0] : sub;
        const map: Record<string, string> = {
          extensionName: "FrilLens",
          popupOn: "ON",
          popupOff: "OFF",
          popupDetection: "Detection",
          safeMode: "Safe",
          searchAssets: "Search assets",
          filterAll: "All",
          filterImage: "Images",
          hostAccessTitle: "Host access",
          hostAccessAllowShort: "Allow",
          hostAccessAllowHost: `Allow access for ${value}`,
          hostAccessToggleLabel: `${Array.isArray(sub) ? sub[0] : value} awaiting access across ${Array.isArray(sub) ? sub[1] : ""} hosts`,
          hostAccessToggleLabelSingle: `${value} awaiting access on 1 host`,
          hostAccessMoreActions: "More options",
          hostAccessAllow: "Allow access",
          hostAccessRetry: "Retry verification",
          hostAccessManage: "Manage host access",
          hostAccessRevoke: "Revoke",
          hostAccessRevoked: "Permission revoked",
          hostAccessDenied: "Permission denied",
          hostAccessGranted: "Access granted",
          hostAccessPermissionRequired: "Permission required",
          hostAccessRetrying: "Retrying…",
          hostAccessUnavailable: "Unavailable",
          hostAccessRestricted: "Restricted",
          hostAccessImageCount: `${value} images`,
          hostAccessImageCountSingle: "1 image",
          hostAccessManageNote:
            "Chrome keeps granted host access until you revoke it.",
          hostAccessNoGrantedHosts: "No optional host permissions granted.",
          hostAccessCurrentPage: "Used on this page",
          counterDetected: `${value} detected`,
          counterVerified: `${value} verified`,
          counterAwaitingAccess: `${value} awaiting access`,
          popupAllowImageHost: "Allow image host",
          popupHostPermissionDenied: "Permission denied",
          closeAssetDetail: "Close",
          trustVerified: "Verified",
          trustUnverified: "Unverified",
          trustUnsafe: "Unsafe",
          trustChecking: "Verifying…",
          trustNotChecked: "Pending",
          noAssets: "No assets",
        };
        return map[key] ?? key;
      },
    },
    tabs: {
      query: vi.fn(async () => [{ id: 42, windowId: 7, url: activeUrl }]),
      onUpdated: {
        addListener: (
          fn: (tabId: number, info: chrome.tabs.OnUpdatedInfo) => void,
        ) => tabUpdatedListeners.add(fn),
        removeListener: (
          fn: (tabId: number, info: chrome.tabs.OnUpdatedInfo) => void,
        ) => tabUpdatedListeners.delete(fn),
      },
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onReplaced: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript },
    permissions: {
      contains: vi.fn(async ({ origins }: { origins?: string[] }) =>
        Boolean(origins?.length && origins.every((o) => grantedOrigins.has(o))),
      ),
      getAll: vi.fn(async () => ({ origins: [...grantedOrigins] })),
      request: permissionsRequest,
      remove: permissionsRemove,
      onAdded: {
        addListener: (fn: (p: chrome.permissions.Permissions) => void) =>
          addedListeners.add(fn),
        removeListener: (fn: (p: chrome.permissions.Permissions) => void) =>
          addedListeners.delete(fn),
      },
      onRemoved: {
        addListener: (fn: (p: chrome.permissions.Permissions) => void) =>
          removedListeners.add(fn),
        removeListener: (fn: (p: chrome.permissions.Permissions) => void) =>
          removedListeners.delete(fn),
      },
    },
    storage: {
      session: {
        get: vi.fn(async (key: string | null) =>
          key === null
            ? Object.fromEntries(storage)
            : { [key]: storage.get(key) },
        ),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(values)) storage.set(k, v);
        }),
        remove: vi.fn(async (key: string) => {
          storage.delete(key);
        }),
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
    runtime: {
      sendMessage: vi.fn(
        async (message: { type?: string; action?: string }) => {
          if (message?.type === "frillens-quick-detection") {
            if (message.action === "stop") {
              storage.delete(detectionKey(42));
              return { enabled: false };
            }
            if (message.action === "start") {
              storage.set(detectionKey(42), new URL(activeUrl).origin);
              return { enabled: true };
            }
            return {
              enabled:
                storage.get(detectionKey(42)) === new URL(activeUrl).origin,
            };
          }
          return null;
        },
      ),
    },
  };

  vi.stubGlobal("chrome", chromeMock);
  vi.stubGlobal("fetch", fetchMock);
  if (!globalThis.IntersectionObserver) {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
  }
  if (!globalThis.ResizeObserver) {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
  }

  return {
    grantedOrigins,
    fetchCounts,
    executeScript,
    permissionsRequest,
    permissionsRemove,
    getScanCount: () => executeScanCount,
    setRequestOutcome: (mode: "grant" | "deny") => {
      requestOutcome = mode;
    },
    navigateTo: (url: string, docId: string, generation: string) => {
      activeUrl = url;
      activeDocId = docId;
      activeGeneration = generation;
      for (const fn of tabUpdatedListeners) fn(42, { url, status: "loading" });
    },
    turnOffDetection: () => {
      storage.delete(detectionKey(42));
    },
  };
}

function findButton(container: HTMLElement, text: string | RegExp) {
  return [...container.querySelectorAll("button")].find((btn) =>
    typeof text === "string"
      ? btn.textContent?.trim() === text
      : text.test(btn.textContent?.trim() ?? ""),
  );
}

describe("cross-origin host access, reverification, and security regression suite", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("handles same-origin, CORS, multi-CDN non-CORS, automatic reverification, malicious/HTML/403/redirect payloads, and Safe mode", async () => {
    const entries = new Map<string, MockServerEntry>([
      [`${PAGE_ORIGIN}/local.png`, { cors: true }],
      ["https://cors-cdn.example.test/ok.png", { cors: true }],
      ["https://i.cdn-a.test/photo-1.png?token=secret1", { cors: false }],
      ["https://i.cdn-a.test/photo-2.png?token=secret2", { cors: false }],
      [
        "https://i.cdn-a.test/masquerade.png",
        {
          cors: false,
          mime: "text/html",
          body: "<html><body>nope</body></html>",
        },
      ],
      [
        "https://i.cdn-a.test/bad-sig.png",
        { cors: false, mime: "image/png", body: "not-a-png-payload" },
      ],
      [
        "https://i.cdn-a.test/malicious.svg",
        { cors: false, mime: "image/svg+xml", body: UNSAFE_SVG },
      ],
      [
        "https://i.cdn-a.test/safe.svg",
        { cors: false, mime: "image/svg+xml", body: SAFE_SVG },
      ],
      ["https://i.cdn-b.test/banner.png", { cors: false }],
      ["https://i.cdn-b.test/forbidden.png", { cors: true, status: 403 }],
      ["https://i.cdn-b.test/redirect.png", { cors: true, redirect: true }],
      ["https://i.cdn-b.test/timeout.png", { cors: true, failOnce: true }],
    ]);
    const env = setupMultiOriginChrome(entries);

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });

    try {
      await session.inspect(true, 42);
      expect(env.getScanCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2500);

      const byName = (name: string) =>
        state?.assets.find((a) => a.name === name);

      expect(assetTrust(byName("local.png")!)).toBe("verified");
      expect(assetTrust(byName("ok.png")!)).toBe("verified");
      expect(canShowAssetInSafeMode(byName("local.png")!)).toBe(true);
      expect(canShowAssetInSafeMode(byName("ok.png")!)).toBe(true);

      for (const name of [
        "photo-1.png",
        "photo-2.png",
        "masquerade.png",
        "bad-sig.png",
        "malicious.svg",
        "safe.svg",
        "banner.png",
      ]) {
        const item = byName(name)!;
        expect(item.acquisitionState).toBe("permission_required");
        expect(assetTrust(item)).toBe("unverified");
        expect(canShowAssetInSafeMode(item)).toBe(false);
      }

      expect(byName("forbidden.png")?.acquisitionState).toBe("restricted");
      expect(byName("redirect.png")?.acquisitionState).toBe("unavailable");
      expect(byName("timeout.png")?.acquisitionState).toBe("unavailable");

      expect(
        state?.hostGroups?.map((g) => [g.displayHost, g.awaitingCount]),
      ).toEqual([
        ["i.cdn-a.test", 6],
        ["i.cdn-b.test", 1],
      ]);
      expect(
        state?.hostGroups?.every((g) => !g.displayHost.includes("token")),
      ).toBe(true);

      env.grantedOrigins.add("https://i.cdn-a.test/*");
      const queued = await session.reverifyHost("https://i.cdn-a.test/*", [
        byName("photo-2.png")!.id,
      ]);
      expect(queued).toBe(6);
      expect(env.getScanCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(2500);

      expect(assetTrust(byName("photo-1.png")!)).toBe("verified");
      expect(assetTrust(byName("photo-2.png")!)).toBe("verified");
      expect(assetTrust(byName("safe.svg")!)).toBe("verified");
      expect(canShowAssetInSafeMode(byName("photo-1.png")!)).toBe(true);
      expect(canShowAssetInSafeMode(byName("photo-2.png")!)).toBe(true);
      expect(canShowAssetInSafeMode(byName("safe.svg")!)).toBe(true);

      expect(assetTrust(byName("masquerade.png")!)).toBe("unsafe");
      expect(assetTrust(byName("bad-sig.png")!)).toBe("unsafe");
      expect(assetTrust(byName("malicious.svg")!)).toBe("unsafe");
      expect(canShowAssetInSafeMode(byName("masquerade.png")!)).toBe(false);
      expect(canShowAssetInSafeMode(byName("bad-sig.png")!)).toBe(false);
      expect(canShowAssetInSafeMode(byName("malicious.svg")!)).toBe(false);

      expect(byName("banner.png")?.acquisitionState).toBe(
        "permission_required",
      );
      expect(env.fetchCounts.get(`${PAGE_ORIGIN}/local.png`)).toBe(1);
      expect(env.fetchCounts.get("https://cors-cdn.example.test/ok.png")).toBe(
        1,
      );

      expect(await session.reverifyHost("https://i.cdn-a.test/*")).toBe(0);

      const retried = await session.retryUnavailable();
      expect(retried).toBe(1);
      await vi.advanceTimersByTimeAsync(1500);
      expect(assetTrust(byName("timeout.png")!)).toBe("verified");
      expect(env.fetchCounts.get("https://i.cdn-b.test/forbidden.png")).toBe(1);
      expect(env.fetchCounts.get("https://i.cdn-b.test/redirect.png")).toBe(1);

      const counts = summarizeAssetCounts(state?.assets ?? []);
      expect(counts.detected).toBe(12);
      expect(counts.verified).toBe(6);
      expect(counts.awaitingAccess).toBe(1);
      expect(counts.unsafe).toBe(3);
      expect(counts.restricted).toBe(1);
      expect(counts.unavailable).toBe(1);

      const handled = await session.syncHostPermissionsRemoved([
        "https://i.cdn-a.test/*",
      ]);
      expect(handled).toBe(true);
      expect(assetTrust(byName("photo-1.png")!)).toBe("verified");
      expect(assetTrust(byName("photo-2.png")!)).toBe("verified");
    } finally {
      session.dispose();
    }
  });

  it("reuses previously granted host permissions automatically without prompting", async () => {
    const entries = new Map<string, MockServerEntry>([
      ["https://i.pregranted.test/hero.png", { cors: false }],
    ]);
    const env = setupMultiOriginChrome(entries);
    env.grantedOrigins.add("https://i.pregranted.test/*");

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(2000);
      const hero = state?.assets[0];
      expect(hero).toBeDefined();
      expect(assetTrust(hero!)).toBe("verified");
      expect(env.permissionsRequest).not.toHaveBeenCalled();
      expect(state?.grantedHostPatterns).toContain(
        "https://i.pregranted.test/*",
      );
    } finally {
      session.dispose();
    }
  });

  it("reuses previously granted host permissions in automatic advanced/font verification", async () => {
    // Minimal valid WOFF header bytes aren't required to prove extension_host reuse:
    // verify the automatic reader chooses extension_host fetch instead of page_cors.
    const entries = new Map<string, MockServerEntry>([
      [
        "https://fonts.pregranted.test/inter.woff2",
        { cors: false, mime: "font/woff2", body: "wOF2invalid" },
      ],
    ]);
    const env = setupMultiOriginChrome(entries);
    env.grantedOrigins.add("https://fonts.pregranted.test/*");

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(2000);
      const font = state?.assets.find((a) => a.name === "inter.woff2");
      expect(font).toBeDefined();
      expect(
        font?.acquisition?.some(
          (attempt) =>
            attempt.strategy === "extension_host" &&
            attempt.permission === "granted",
        ),
      ).toBe(true);
      expect(env.permissionsRequest).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  it("cancels in-flight reads and marks unverified assets permission_revoked on revocation", async () => {
    const entries = new Map<string, MockServerEntry>([
      ["https://i.revoke-midflight.test/slow.png", { cors: false }],
    ]);
    const env = setupMultiOriginChrome(entries);
    env.grantedOrigins.add("https://i.revoke-midflight.test/*");

    let releaseFetch: ((res: Response) => void) | undefined;
    const hangingFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
          releaseFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", hangingFetch);

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(600);
      expect(hangingFetch).toHaveBeenCalled();

      // Revoke permission while fetch is in flight!
      env.grantedOrigins.delete("https://i.revoke-midflight.test/*");
      const handled = await session.syncHostPermissionsRemoved([
        "https://i.revoke-midflight.test/*",
      ]);
      expect(handled).toBe(true);

      // Even if a late response resolves, it must be discarded and never mark Verified or Unsafe.
      releaseFetch?.(
        new Response(PNG_BYTES, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );
      await vi.advanceTimersByTimeAsync(200);
      const asset = state?.assets[0];
      expect(asset).toBeDefined();
      expect(assetTrust(asset!)).toBe("unverified");
      expect(asset?.acquisitionState).toBe("permission_revoked");
    } finally {
      session.dispose();
    }
  });

  it("bounds repeated retry attempts to prevent infinite network loops", async () => {
    const entries = new Map<string, MockServerEntry>([
      [
        "https://i.flaky.test/always-timeout.png",
        { cors: true, timeout: true },
      ],
    ]);
    const env = setupMultiOriginChrome(entries);
    env.grantedOrigins.add("https://i.flaky.test/*");

    const session = createPopupSession(() => {});
    try {
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(1500);
      for (let i = 0; i < 6; i++) {
        await session.retryUnavailable("https://i.flaky.test/*");
        await vi.advanceTimersByTimeAsync(1000);
      }
      // Initial attempt + bounded max 3 manual retries = 4 total attempts.
      expect(
        env.fetchCounts.get("https://i.flaky.test/always-timeout.png") ?? 0,
      ).toBeLessThanOrEqual(4);
    } finally {
      session.dispose();
    }
  });

  it("aborts reverification if navigation or OFF occurs during a pending permission prompt", async () => {
    const entries = new Map<string, MockServerEntry>([
      ["https://i.cdn-nav.test/img.png", { cors: false }],
    ]);
    const env = setupMultiOriginChrome(entries);

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(1500);
      expect(state?.assets[0]?.acquisitionState).toBe("permission_required");
      const callsBefore = env.fetchCounts.get("https://i.cdn-nav.test/img.png");

      env.navigateTo("https://other.example.test/", "doc-2", "2".repeat(32));
      env.grantedOrigins.add("https://i.cdn-nav.test/*");
      expect(await session.reverifyHost("https://i.cdn-nav.test/*")).toBe(0);
      expect(env.fetchCounts.get("https://i.cdn-nav.test/img.png")).toBe(
        callsBefore,
      );

      env.navigateTo(PAGE_URL, "doc-3", "3".repeat(32));
      env.grantedOrigins.delete("https://i.cdn-nav.test/*");
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(1500);
      const callsBeforeOff = env.fetchCounts.get(
        "https://i.cdn-nav.test/img.png",
      );
      env.turnOffDetection();
      env.grantedOrigins.add("https://i.cdn-nav.test/*");
      expect(await session.reverifyHost("https://i.cdn-nav.test/*")).toBe(0);
      expect(env.fetchCounts.get("https://i.cdn-nav.test/img.png")).toBe(
        callsBeforeOff,
      );
    } finally {
      session.dispose();
    }
  });

  it("renders compact collapsed Host Access UI under Safe mode, handles allow/deny/revoke via overflow menu, and synchronizes Popup and Side Panel", async () => {
    const entries = new Map<string, MockServerEntry>([
      ["https://i.cdn-ui.test/pic-1.png", { cors: false }],
      ["https://i.cdn-ui.test/pic-2.png", { cors: false }],
    ]);
    const env = setupMultiOriginChrome(entries);

    const popupEl = document.createElement("div");
    const panelEl = document.createElement("div");
    document.body.append(popupEl, panelEl);
    const popupRoot = createRoot(popupEl);
    const panelRoot = createRoot(panelEl);

    try {
      await act(async () => {
        popupRoot.render(
          <QuickAssetExplorer layout="compact" surface="popup" />,
        );
        panelRoot.render(
          <QuickAssetExplorer layout="expanded" surface="sidepanel" />,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      // Both Popup and Side Panel keep Safe mode ON, start collapsed by default,
      // omit redundant verbose headings/labels, and do not prompt automatically.
      expect(env.permissionsRequest).not.toHaveBeenCalled();
      for (const el of [popupEl, panelEl]) {
        expect(el.textContent).toContain("2 detected");
        expect(el.textContent).toContain("2 awaiting access");
        expect(el.textContent).not.toContain("Image access required");
        expect(el.textContent).not.toContain("awaiting verification");
        expect(el.textContent).not.toContain("Awaiting verification");
        expect(el.textContent).not.toContain("Manage host access");
        const toggle = findButton(el, /2 awaiting access/);
        expect(toggle?.getAttribute("aria-expanded")).toBe("false");
        // Collapsed by default: host row is not rendered yet.
        expect(el.textContent).not.toContain("i.cdn-ui.test");
      }

      // Open the compact host popover explicitly in Popup.
      await act(async () => {
        findButton(popupEl, /2 awaiting access/)?.click();
      });
      expect(
        findButton(popupEl, /2 awaiting access/)?.getAttribute("aria-expanded"),
      ).toBe("true");
      expect(popupEl.textContent).toContain("i.cdn-ui.test");
      expect(popupEl.textContent).not.toContain("2 images");
      // Side panel remains independently collapsed.
      expect(
        findButton(panelEl, /2 awaiting access/)?.getAttribute("aria-expanded"),
      ).toBe("false");

      // 1. Deny permission -> announces Permission denied without looping prompts.
      env.setRequestOutcome("deny");
      await act(async () => {
        findButton(popupEl, "Allow")?.click();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(popupEl.querySelector('[role="status"]')?.textContent).toContain(
        "Permission denied",
      );
      expect(env.permissionsRequest).toHaveBeenCalledTimes(1);

      // 2. Explicit Allow -> grants, removes host immediately, and synchronizes BOTH views under Safe mode!
      env.setRequestOutcome("grant");
      await act(async () => {
        findButton(popupEl, "Allow")?.click();
        await vi.advanceTimersByTimeAsync(2500);
      });

      for (const el of [popupEl, panelEl]) {
        expect(el.textContent).toContain("2 verified");
        expect(findButton(el, /awaiting access/)).toBeUndefined();
        expect(el.querySelectorAll("li[data-host-pattern]")).toHaveLength(0);
      }

      // 3. Overflow menu -> Manage host access reveals granted host and allows explicit Revoke.
      await act(async () => {
        popupEl
          .querySelector<HTMLButtonElement>('button[aria-label="More options"]')
          ?.click();
      });
      await act(async () => {
        popupEl
          .querySelector<HTMLButtonElement>('button[role="menuitem"]')
          ?.click();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(popupEl.textContent).toContain("Manage host access");
      expect(popupEl.textContent).toContain("i.cdn-ui.test");
      expect(findButton(popupEl, "Revoke")).toBeTruthy();

      await act(async () => {
        findButton(popupEl, "Revoke")?.click();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(env.permissionsRemove).toHaveBeenCalledWith({
        origins: ["https://i.cdn-ui.test/*"],
      });
      for (const el of [popupEl, panelEl]) {
        expect(el.textContent).toContain("2 verified");
      }
    } finally {
      await act(async () => {
        popupRoot.unmount();
        panelRoot.unmount();
      });
      popupEl.remove();
      panelEl.remove();
    }
  });

  it("removes granted hosts immediately while reverification continues in flight and supports multiple host grants", async () => {
    const entries = new Map<string, MockServerEntry>([
      ["https://cdn-first.test/a1.png", { cors: false }],
      ["https://cdn-first.test/a2.png", { cors: false }],
      ["https://cdn-second.test/b1.png", { cors: false }],
    ]);
    const env = setupMultiOriginChrome(entries);

    // Defer authorized fetches to prove the granted host disappears from the
    // pending-access list BEFORE verification completes, and verification continues independently.
    const deferredFetches: Array<{
      url: string;
      resolve: (res: Response) => void;
    }> = [];
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://cdn-first.test/")) {
          return new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
            deferredFetches.push({ url, resolve });
          });
        }
        return baseFetch(input, init);
      }),
    );

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<QuickAssetExplorer layout="compact" surface="popup" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });

      // Collapsed by default with 3 awaiting access across 2 hosts.
      const toggle = findButton(container, /3 awaiting access/);
      expect(toggle?.getAttribute("aria-expanded")).toBe("false");

      await act(async () => {
        toggle?.click();
      });
      const rowsBefore = [
        ...container.querySelectorAll("li[data-host-pattern]"),
      ];
      expect(
        rowsBefore.map((r) => r.getAttribute("data-host-pattern")),
      ).toEqual(["https://cdn-first.test/*", "https://cdn-second.test/*"]);

      // Grant host 1 -> must disappear IMMEDIATELY even while its fetches are still pending!
      await act(async () => {
        rowsBefore[0]?.querySelector<HTMLButtonElement>("button")?.click();
        await vi.advanceTimersByTimeAsync(250);
      });

      // Host 1 is gone immediately; never shown with Retrying / Granted / Awaiting verification.
      const rowsAfterFirstGrant = [
        ...container.querySelectorAll("li[data-host-pattern]"),
      ];
      expect(
        rowsAfterFirstGrant.map((r) => r.getAttribute("data-host-pattern")),
      ).toEqual(["https://cdn-second.test/*"]);
      expect(container.textContent).toContain("1 awaiting access");
      expect(
        container.querySelector('section[aria-label="Host access"]')
          ?.textContent,
      ).not.toContain("cdn-first.test");
      expect(container.textContent).not.toContain("Retrying");

      // Advance so bounded queue starts fetching host 1's assets in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(deferredFetches.length).toBeGreaterThan(0);
      // Host 1 still does not reappear while verification is in progress.
      expect(
        container.querySelector('section[aria-label="Host access"]')
          ?.textContent,
      ).not.toContain("cdn-first.test");

      // Complete deferred fetches -> host 1 assets verify and become export-selectable in Safe mode.
      await act(async () => {
        while (deferredFetches.length > 0) {
          const next = deferredFetches.shift();
          next?.resolve(
            new Response(PNG_BYTES, {
              status: 200,
              headers: { "content-type": "image/png" },
            }),
          );
          await vi.advanceTimersByTimeAsync(300);
        }
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(container.textContent).toContain("2 verified");
      expect(container.textContent).toContain("1 awaiting access");

      // Grant host 2 -> popover closes cleanly and all 3 assets verify.
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            'li[data-host-pattern="https://cdn-second.test/*"] button',
          )
          ?.click();
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(container.textContent).toContain("3 verified");
      expect(findButton(container, /awaiting access/)).toBeUndefined();
      expect(env.permissionsRequest).toHaveBeenCalledTimes(2);
      // Select-all checkbox is enabled for verified assets in Safe mode.
      const selectAll = container.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      );
      expect(selectAll?.disabled).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("never auto-expands on fluctuating counts, preserves user open/closed preference, deduplicates host rows, and handles Escape focus", async () => {
    setupMultiOriginChrome(new Map());
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    const makeGroup = (pattern: string, host: string, count: number) => ({
      pattern,
      origin: pattern.slice(0, -2),
      displayHost: host,
      assetIds: Array.from({ length: count }, (_, i) => i + 1),
      awaitingCount: count,
      verifiedCount: 0,
      verifyingCount: 0,
      unavailableCount: 0,
      imagesOnly: true,
      status: "permission_required" as const,
      permissionGranted: false,
    });

    const baseCounts = {
      detected: 10,
      verified: 2,
      verifying: 0,
      awaitingAccess: 3,
      unavailable: 0,
      restricted: 0,
      unsafe: 0,
      pending: 0,
    };

    try {
      // 1. Starts collapsed even when pending hosts arrive and fluctuate.
      await act(async () => {
        root.render(
          <AssetSummaryStrip
            counts={{ ...baseCounts, awaitingAccess: 0 }}
            groups={[]}
            requestingPatterns={new Set()}
            announcement=""
            sessionKey="tab-1:origin-a:gen-1"
            onAllowHost={() => {}}
          />,
        );
      });
      expect(findButton(container, /awaiting access/)).toBeUndefined();

      await act(async () => {
        root.render(
          <AssetSummaryStrip
            counts={baseCounts}
            groups={[
              makeGroup("https://www.google.com/*", "www.google.com", 3),
              // Duplicate row input must never render twice.
              makeGroup("https://www.google.com/*", "www.google.com", 3),
            ]}
            requestingPatterns={new Set()}
            announcement=""
            sessionKey="tab-1:origin-a:gen-1"
            onAllowHost={() => {}}
          />,
        );
      });
      const trigger = findButton(container, /3 awaiting access/);
      expect(trigger?.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelectorAll("li[data-host-pattern]")).toHaveLength(
        0,
      );

      // More discovery updates arrive -> MUST remain collapsed.
      await act(async () => {
        root.render(
          <AssetSummaryStrip
            counts={{ ...baseCounts, detected: 40, awaitingAccess: 33 }}
            groups={[
              makeGroup("https://www.google.com/*", "www.google.com", 20),
              makeGroup("https://images.openai.com/*", "images.openai.com", 12),
              makeGroup("https://cdn.auth0.com/*", "cdn.auth0.com", 1),
            ]}
            requestingPatterns={new Set()}
            announcement=""
            sessionKey="tab-1:origin-a:gen-1"
            onAllowHost={() => {}}
          />,
        );
      });
      expect(
        findButton(container, /33 awaiting access/)?.getAttribute(
          "aria-expanded",
        ),
      ).toBe("false");

      // 2. User opens popover -> stays open as counts continue to fluctuate.
      await act(async () => {
        findButton(container, /33 awaiting access/)?.click();
      });
      expect(container.querySelectorAll("li[data-host-pattern]")).toHaveLength(
        3,
      );

      await act(async () => {
        root.render(
          <AssetSummaryStrip
            counts={{ ...baseCounts, detected: 45, awaitingAccess: 35 }}
            groups={[
              makeGroup("https://www.google.com/*", "www.google.com", 22),
              makeGroup("https://images.openai.com/*", "images.openai.com", 12),
              makeGroup("https://cdn.auth0.com/*", "cdn.auth0.com", 1),
              makeGroup("https://www.google.com/*", "www.google.com", 22),
            ]}
            requestingPatterns={new Set()}
            announcement=""
            sessionKey="tab-1:origin-a:gen-1"
            onAllowHost={() => {}}
          />,
        );
      });
      expect(
        findButton(container, /35 awaiting access/)?.getAttribute(
          "aria-expanded",
        ),
      ).toBe("true");
      expect(container.querySelectorAll("li[data-host-pattern]")).toHaveLength(
        3,
      );

      // 3. Pressing Escape closes popover and restores focus to the summary toggle.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      const updatedTrigger = findButton(container, /35 awaiting access/);
      expect(updatedTrigger?.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(updatedTrigger);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("never classifies failures on an already-authorized host as missing permission", async () => {
    const entries = new Map<string, MockServerEntry>([
      [
        "https://i.authorized-fail.test/broken.png",
        { cors: false, networkError: true },
      ],
    ]);
    const env = setupMultiOriginChrome(entries);
    env.grantedOrigins.add("https://i.authorized-fail.test/*");

    let state: PopupInspectionState | undefined;
    const session = createPopupSession((next) => {
      state = next;
    });
    try {
      await session.inspect(true, 42);
      await vi.advanceTimersByTimeAsync(2000);
      const asset = state?.assets[0];
      expect(asset).toBeDefined();
      expect(asset?.acquisitionState).toBe("unavailable");
      expect(session.permissionOrigin(asset!)).toBeNull();
      const counts = summarizeAssetCounts(state?.assets ?? []);
      expect(counts.awaitingAccess).toBe(0);
      expect(counts.unavailable).toBe(1);
    } finally {
      session.dispose();
    }
  });
});
