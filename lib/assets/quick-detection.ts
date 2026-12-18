import {
  ALL_DISCOVERY_GROUPS,
  DISCOVERY_PREFERENCE_KEY,
  discoveryFlags,
  discoveryScopeKey,
  readDiscoveryMask,
  validDiscoveryMask,
} from "./discovery-scope";
import { quickObserver } from "./quick-observer";

export type DetectionAction = "status" | "start" | "stop";

export function detectionOrigin(url: string | undefined): string | null {
  try {
    const parsed = new URL(url ?? "");
    return ["http:", "https:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

function hasDifferentPendingOrigin(
  tab: chrome.tabs.Tab | undefined,
  origin: string,
): boolean {
  return (
    tab?.pendingUrl !== undefined && detectionOrigin(tab.pendingUrl) !== origin
  );
}

export function detectionKey(tabId: number): string {
  return `quick-detection:${tabId}`;
}

// Only intent is stored in the trusted, browser-session storage area.
export function createQuickDetectionController(
  onState: (tabId: number, enabled: boolean) => Promise<void> = async () => {},
) {
  const pending = new Map<number, Promise<unknown>>();

  function queue<T>(tabId: number, job: () => Promise<T>): Promise<T> {
    const previous = pending.get(tabId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(job);
    pending.set(tabId, next);
    const cleanup = () => {
      if (pending.get(tabId) === next) pending.delete(tabId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  async function savedOrigin(tabId: number): Promise<string | null> {
    const key = detectionKey(tabId);
    const result = await chrome.storage.session.get(key);
    const value = result[key];
    return typeof value === "string" && detectionOrigin(value) === value
      ? value
      : null;
  }

  async function remove(tabId: number) {
    await chrome.storage.session.remove(detectionKey(tabId));
    await chrome.storage.session.remove(discoveryScopeKey(tabId));
    await onState(tabId, false).catch(() => {});
  }

  async function inject(
    tabId: number,
    origin: string,
    action: "start" | "stop",
    mask = ALL_DISCOVERY_GROUPS,
  ) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        func: quickObserver,
        args:
          action === "start" && mask !== ALL_DISCOVERY_GROUPS
            ? [action, origin, discoveryFlags(mask)]
            : [action, origin],
      });
      return results[0]?.result === true;
    } catch {
      return false;
    }
  }

  async function reconcile(
    tabId: number,
    action: DetectionAction,
    expectedOrigin?: string,
    requestedMask?: unknown,
    deferNavigation = true,
  ) {
    if (requestedMask !== undefined && !validDiscoveryMask(requestedMask))
      return false;
    const previous = await savedOrigin(tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const origin = detectionOrigin(tab?.url);
    if (action === "start" && expectedOrigin && origin !== expectedOrigin) {
      return false;
    }
    if (action === "stop") {
      await remove(tabId);
      if (previous) await inject(tabId, previous, "stop");
      return false;
    }
    if (!origin || (action === "start" && !tab?.active)) {
      await remove(tabId);
      if (previous) await inject(tabId, previous, "stop");
      return false;
    }
    if (
      action === "status" &&
      (previous !== origin || hasDifferentPendingOrigin(tab, origin))
    ) {
      if (previous) {
        await remove(tabId);
        await inject(tabId, previous, "stop");
      } else {
        await onState(tabId, false).catch(() => {});
      }
      return false;
    }
    if (previous && previous !== origin) {
      await remove(tabId);
      await inject(tabId, previous, "stop");
    }
    // A status request can arrive during a same-origin document replacement.
    // Keep authorized intent, but do not report an observer as running yet.
    if (action === "status" && deferNavigation && tab?.status === "loading") {
      return false;
    }
    const mask =
      previous === origin
        ? await readDiscoveryMask(tabId)
        : (requestedMask ?? ALL_DISCOVERY_GROUPS);
    let injected = await inject(tabId, origin, "start", mask);
    if (!injected && action === "status" && deferNavigation) {
      const latest = await chrome.tabs.get(tabId).catch(() => undefined);
      if (
        latest &&
        detectionOrigin(latest.url) === origin &&
        !hasDifferentPendingOrigin(latest, origin)
      ) {
        // The completion event will reconcile the replacement document.
        if (latest.status === "loading") return false;
        // Retry once only when a different same-origin document committed.
        if (latest.url !== tab?.url) {
          injected = await inject(tabId, origin, "start", mask);
        }
      }
    }
    if (!injected) {
      // Stable failures and lost grants still fail closed.
      await remove(tabId);
      return false;
    }
    const current = await chrome.tabs.get(tabId).catch(() => undefined);
    if (
      !current ||
      detectionOrigin(current.url) !== origin ||
      hasDifferentPendingOrigin(current, origin) ||
      (action === "start" && !current.active)
    ) {
      await remove(tabId);
      await inject(tabId, origin, "stop");
      return false;
    }
    if (
      action === "status" &&
      deferNavigation &&
      current.status === "loading"
    ) {
      return false;
    }
    await chrome.storage.session.set({
      [discoveryScopeKey(tabId)]: mask,
      [detectionKey(tabId)]: origin,
    });
    if (action === "start") {
      await chrome.storage.session
        .remove(DISCOVERY_PREFERENCE_KEY)
        .catch(() => {});
    }
    await onState(tabId, true).catch(() => {});
    return true;
  }

  return {
    request(
      tabId: number,
      action: DetectionAction,
      expectedOrigin?: string,
      requestedMask?: unknown,
    ) {
      return queue(tabId, () =>
        reconcile(tabId, action, expectedOrigin, requestedMask),
      );
    },
    updated(tabId: number, change: chrome.tabs.OnUpdatedInfo) {
      if (change.status !== "complete" && !change.url) return Promise.resolve();
      return queue(tabId, async () => {
        if (!(await savedOrigin(tabId))) return;
        // A new same-origin document can inherit the existing activeTab grant;
        // cross-origin navigation must never acquire a new grant automatically.
        if (change.status === "complete") {
          await reconcile(tabId, "status");
        } else {
          const previous = await savedOrigin(tabId);
          if (detectionOrigin(change.url) !== previous) {
            await remove(tabId);
            if (previous) await inject(tabId, previous, "stop");
          }
        }
      });
    },
    removed(tabId: number) {
      // Chrome discards per-tab action icons when the tab is removed.
      return queue(tabId, async () => {
        await chrome.storage.session.remove(detectionKey(tabId));
        await chrome.storage.session.remove(discoveryScopeKey(tabId));
      });
    },
    async permissionsRemoved() {
      const values = await chrome.storage.session.get(null);
      const tabIds = Object.keys(values).flatMap((key) => {
        const match = /^quick-detection:(\d+)$/.exec(key);
        const id = match ? Number(match[1]) : NaN;
        return Number.isSafeInteger(id) && id >= 0 ? [id] : [];
      });
      const invalidated: number[] = [];
      await Promise.all(
        tabIds.map((tabId) =>
          queue(tabId, async () => {
            const active = await reconcile(
              tabId,
              "status",
              undefined,
              undefined,
              false,
            );
            if (!active) invalidated.push(tabId);
          }),
        ),
      );
      return invalidated;
    },
  };
}

export async function requestQuickDetection(
  tabId: number,
  action: DetectionAction,
  expectedOrigin?: string,
  requestedMask?: number,
): Promise<boolean> {
  const result: unknown = await chrome.runtime.sendMessage({
    type: "frillens-quick-detection",
    tabId,
    action,
    ...(expectedOrigin ? { expectedOrigin } : {}),
    ...(requestedMask === undefined ? {} : { requestedMask }),
  });
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { enabled?: unknown }).enabled === true
  );
}
