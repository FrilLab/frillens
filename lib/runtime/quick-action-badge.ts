import type { Asset } from "../../types/asset";
import { isMediaCategory } from "../assets/media";
import { detectionKey, detectionOrigin } from "../assets/quick-detection";
import { quickDocumentIdentity } from "../assets/quick-observer";
import { setQuickActionIcon } from "./quick-action-icon";
import type { QuickDocumentScope } from "./quick-operation";

export const QUICK_BADGE_MESSAGE = "frillens-quick-badge";
export const BADGE_BACKGROUND_COLOR = "#1186CE";
export const BADGE_TEXT_COLOR = "#FFFFFF";

export interface QuickBadgeSnapshot {
  origin: string;
  documentId: string;
  generation: string;
  count: number;
  scanning: boolean;
}

export interface QuickBadgeMessage {
  type: typeof QUICK_BADGE_MESSAGE;
  scope: QuickDocumentScope;
  count: number;
  scanning: boolean;
}

type AppliedTabState =
  | { enabled: false }
  | { enabled: true; snapshot: QuickBadgeSnapshot | null };

const isTabOrWindowId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function badgeKey(tabId: number): string {
  return `quick-badge:${tabId}`;
}

/** Canonical distinct detected asset count, independent of verification status
 * and UI filters, excluding any retired media categories outside public scope. */
export function countDetectedAssets(assets: readonly Asset[]): number {
  let count = 0;
  for (const asset of assets) {
    if (!isMediaCategory(asset.category)) count++;
  }
  return count;
}

/** Exact counts 0..9999, then compact <=4-character notation for larger values. */
export function formatBadgeCount(count: number): string {
  if (!Number.isSafeInteger(count) || count < 0) return "";
  if (count <= 9999) return String(count);
  if (count < 1_000_000) return `${Math.floor(count / 1000)}k`;
  if (count < 1_000_000_000) return `${Math.floor(count / 1_000_000)}M`;
  if (count < 1_000_000_000_000) return `${Math.floor(count / 1_000_000_000)}G`;
  return "999G";
}

function localizedMessage(key: string, substitutions?: string[]): string {
  try {
    return chrome.i18n?.getMessage?.(key, substitutions) ?? "";
  } catch {
    return "";
  }
}

export function formatActionTitle(
  enabled: boolean,
  count?: number,
  scanning = false,
): string {
  if (!enabled) {
    return localizedMessage("extensionName") || "FrilLens";
  }
  if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
    return (
      localizedMessage("actionTitleDetecting") ||
      "FrilLens — Detection ON (open to inspect assets)"
    );
  }
  const exact = count.toLocaleString();
  if (scanning) {
    return (
      localizedMessage("actionTitleDetectedCountScanning", [exact]) ||
      `FrilLens — ${exact} detected assets (scanning)`
    );
  }
  return (
    localizedMessage("actionTitleDetectedCount", [exact]) ||
    `FrilLens — ${exact} detected assets (last confirmed)`
  );
}

function isValidDocumentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9-]{1,64}$/i.test(value);
}

function isValidGeneration(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function isValidScope(value: unknown): value is QuickDocumentScope {
  if (!value || typeof value !== "object") return false;
  const scope = value as Partial<QuickDocumentScope>;
  return (
    isTabOrWindowId(scope.tabId) &&
    isTabOrWindowId(scope.windowId) &&
    isValidDocumentId(scope.documentId) &&
    typeof scope.origin === "string" &&
    typeof scope.href === "string" &&
    scope.href.length <= 8192 &&
    detectionOrigin(scope.href) === scope.origin &&
    isValidGeneration(scope.generation)
  );
}

function isValidSnapshot(value: unknown): value is QuickBadgeSnapshot {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<QuickBadgeSnapshot>;
  return (
    typeof record.origin === "string" &&
    detectionOrigin(record.origin) === record.origin &&
    isValidDocumentId(record.documentId) &&
    isValidGeneration(record.generation) &&
    typeof record.count === "number" &&
    Number.isSafeInteger(record.count) &&
    record.count >= 0 &&
    typeof record.scanning === "boolean"
  );
}

function isValidBadgeMessage(value: unknown): value is QuickBadgeMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<QuickBadgeMessage>;
  return (
    message.type === QUICK_BADGE_MESSAGE &&
    isValidScope(message.scope) &&
    typeof message.count === "number" &&
    Number.isSafeInteger(message.count) &&
    message.count >= 0 &&
    typeof message.scanning === "boolean"
  );
}

function sameSnapshot(
  a: QuickBadgeSnapshot | null,
  b: QuickBadgeSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.origin === b.origin &&
    a.documentId === b.documentId &&
    a.generation === b.generation &&
    a.count === b.count &&
    a.scanning === b.scanning
  );
}

function sameApplied(
  a: AppliedTabState | undefined,
  b: AppliedTabState,
): boolean {
  if (!a || a.enabled !== b.enabled) return false;
  if (!a.enabled || !b.enabled) return true;
  return sameSnapshot(a.snapshot, b.snapshot);
}

function hasDifferentPendingOrigin(
  tab: chrome.tabs.Tab | undefined,
  origin: string,
): boolean {
  return (
    tab?.pendingUrl !== undefined && detectionOrigin(tab.pendingUrl) !== origin
  );
}

async function applyActionAppearance(
  tabId: number | undefined,
  enabled: boolean,
  snapshot: QuickBadgeSnapshot | null,
  updateIcon: boolean,
  styledTabs: Set<number>,
): Promise<void> {
  const target = tabId === undefined ? {} : { tabId };
  if (updateIcon) {
    await setQuickActionIcon(tabId, enabled);
  }
  try {
    const text = enabled && snapshot ? formatBadgeCount(snapshot.count) : "";
    if (text && (tabId === undefined || !styledTabs.has(tabId))) {
      await chrome.action.setBadgeBackgroundColor?.({
        ...target,
        color: BADGE_BACKGROUND_COLOR,
      });
      await chrome.action.setBadgeTextColor?.({
        ...target,
        color: BADGE_TEXT_COLOR,
      });
      if (tabId !== undefined) styledTabs.add(tabId);
    }
    await chrome.action.setBadgeText?.({ ...target, text });
    await chrome.action.setTitle?.({
      ...target,
      title: formatActionTitle(
        enabled,
        enabled && snapshot ? snapshot.count : undefined,
        Boolean(snapshot?.scanning),
      ),
    });
  } catch {
    // Badge/tooltip failures must never affect detection, discovery, or exports.
  }
}

export function createQuickActionBadgeController() {
  const pending = new Map<number, Promise<unknown>>();
  const applied = new Map<number, AppliedTabState>();
  const styledTabs = new Set<number>();

  function queue<T>(tabId: number, work: () => Promise<T>): Promise<T> {
    const previous = pending.get(tabId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    pending.set(tabId, next);
    const cleanup = () => {
      if (pending.get(tabId) === next) pending.delete(tabId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  async function readDetectionOrigin(tabId: number): Promise<string | null> {
    const key = detectionKey(tabId);
    const stored = await chrome.storage.session.get(key);
    const value = stored[key];
    return typeof value === "string" && detectionOrigin(value) === value
      ? value
      : null;
  }

  async function readSnapshot(
    tabId: number,
    expectedOrigin: string,
  ): Promise<QuickBadgeSnapshot | null> {
    const key = badgeKey(tabId);
    const stored = await chrome.storage.session.get(key);
    const value = stored[key];
    return isValidSnapshot(value) && value.origin === expectedOrigin
      ? value
      : null;
  }

  async function verifyLiveDocument(
    scope: QuickDocumentScope,
  ): Promise<boolean> {
    try {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: scope.tabId, documentIds: [scope.documentId] },
        world: "ISOLATED",
        func: quickDocumentIdentity,
        args: [scope.origin],
      });
      return (
        result?.frameId === 0 &&
        result.documentId === scope.documentId &&
        result.result?.generation === scope.generation &&
        result.result.href === scope.href
      );
    } catch {
      return false;
    }
  }

  async function setEnabled(tabId: number, enabled: boolean): Promise<void> {
    await queue(tabId, async () => {
      if (!enabled) {
        await chrome.storage.session.remove(badgeKey(tabId)).catch(() => {});
        const next: AppliedTabState = { enabled: false };
        if (sameApplied(applied.get(tabId), next)) return;
        await applyActionAppearance(tabId, false, null, true, styledTabs);
        applied.set(tabId, next);
        return;
      }
      const origin = await readDetectionOrigin(tabId);
      if (!origin) {
        await chrome.storage.session.remove(badgeKey(tabId)).catch(() => {});
        const next: AppliedTabState = { enabled: false };
        if (sameApplied(applied.get(tabId), next)) return;
        await applyActionAppearance(tabId, false, null, true, styledTabs);
        applied.set(tabId, next);
        return;
      }
      const snapshot = await readSnapshot(tabId, origin);
      const next: AppliedTabState = { enabled: true, snapshot };
      if (sameApplied(applied.get(tabId), next)) return;
      await applyActionAppearance(
        tabId,
        true,
        snapshot,
        applied.get(tabId)?.enabled !== true,
        styledTabs,
      );
      applied.set(tabId, next);
    });
  }

  async function clearCount(tabId: number, tabRemoved = false): Promise<void> {
    await queue(tabId, async () => {
      await chrome.storage.session.remove(badgeKey(tabId)).catch(() => {});
      if (tabRemoved) {
        applied.delete(tabId);
        styledTabs.delete(tabId);
        return;
      }
      const origin = await readDetectionOrigin(tabId);
      const next: AppliedTabState = origin
        ? { enabled: true, snapshot: null }
        : { enabled: false };
      if (sameApplied(applied.get(tabId), next)) return;
      await applyActionAppearance(tabId, next.enabled, null, false, styledTabs);
      applied.set(tabId, next);
    });
  }

  async function updateCount(
    scope: QuickDocumentScope,
    count: number,
    scanning: boolean,
  ): Promise<boolean> {
    if (
      !isValidScope(scope) ||
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      typeof scanning !== "boolean"
    ) {
      return false;
    }
    return queue(scope.tabId, async () => {
      const origin = await readDetectionOrigin(scope.tabId);
      if (origin !== scope.origin) return false;
      const tab = await chrome.tabs.get(scope.tabId).catch(() => undefined);
      if (
        !tab ||
        tab.windowId !== scope.windowId ||
        tab.url !== scope.href ||
        tab.status === "loading" ||
        hasDifferentPendingOrigin(tab, scope.origin)
      ) {
        return false;
      }
      const snapshot: QuickBadgeSnapshot = {
        origin: scope.origin,
        documentId: scope.documentId,
        generation: scope.generation,
        count,
        scanning,
      };
      const next: AppliedTabState = { enabled: true, snapshot };
      if (sameApplied(applied.get(scope.tabId), next)) return true;
      if (!(await verifyLiveDocument(scope))) return false;
      if ((await readDetectionOrigin(scope.tabId)) !== scope.origin) {
        return false;
      }
      await chrome.storage.session
        .set({ [badgeKey(scope.tabId)]: snapshot })
        .catch(() => {});
      await applyActionAppearance(
        scope.tabId,
        true,
        snapshot,
        applied.get(scope.tabId)?.enabled !== true,
        styledTabs,
      );
      applied.set(scope.tabId, next);
      return true;
    });
  }

  async function handleMessage(message: unknown): Promise<boolean> {
    if (!isValidBadgeMessage(message)) return false;
    return updateCount(message.scope, message.count, message.scanning);
  }

  async function hydrate(): Promise<void> {
    await applyActionAppearance(undefined, false, null, true, styledTabs);
    try {
      await chrome.action.setBadgeBackgroundColor?.({
        color: BADGE_BACKGROUND_COLOR,
      });
      await chrome.action.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR });
    } catch {
      // Ignore styling errors during startup hydration.
    }
    const stored = await chrome.storage.session.get(null).catch(() => ({}));
    const activeTabs = new Map<number, string>();
    const badgeTabs = new Set<number>();
    for (const [key, value] of Object.entries(stored)) {
      const detectionMatch = /^quick-detection:(\d+)$/.exec(key);
      if (detectionMatch) {
        const tabId = Number(detectionMatch[1]);
        if (
          isTabOrWindowId(tabId) &&
          typeof value === "string" &&
          detectionOrigin(value) === value
        ) {
          activeTabs.set(tabId, value);
        }
        continue;
      }
      const badgeMatch = /^quick-badge:(\d+)$/.exec(key);
      if (badgeMatch) {
        const tabId = Number(badgeMatch[1]);
        if (isTabOrWindowId(tabId)) badgeTabs.add(tabId);
      }
    }
    await Promise.all([
      ...[...activeTabs.entries()].map(([tabId, origin]) =>
        queue(tabId, async () => {
          const tab = await chrome.tabs.get(tabId).catch(() => undefined);
          if (
            !tab ||
            detectionOrigin(tab.url) !== origin ||
            hasDifferentPendingOrigin(tab, origin)
          ) {
            await chrome.storage.session
              .remove(badgeKey(tabId))
              .catch(() => {});
            applied.delete(tabId);
            styledTabs.delete(tabId);
            return;
          }
          const snapshot = await readSnapshot(tabId, origin);
          const next: AppliedTabState = { enabled: true, snapshot };
          await applyActionAppearance(tabId, true, snapshot, true, styledTabs);
          applied.set(tabId, next);
        }),
      ),
      ...[...badgeTabs]
        .filter((tabId) => !activeTabs.has(tabId))
        .map((tabId) =>
          chrome.storage.session.remove(badgeKey(tabId)).catch(() => {}),
        ),
    ]);
  }

  return {
    setEnabled,
    clearCount,
    updateCount,
    handleMessage,
    hydrate,
  };
}

/** Coalesces rapid view-side updates and skips redundant messages when the
 * canonical count, scanning state, and document scope have not changed. */
export function createBadgePublisher(
  send: (message: QuickBadgeMessage) => Promise<unknown> = (message) =>
    chrome.runtime.sendMessage(message),
) {
  let disposed = false;
  let pending: QuickBadgeMessage | null = null;
  let scheduled = false;
  let lastSentKey = "";

  function messageKey(message: QuickBadgeMessage): string {
    const { scope, count, scanning } = message;
    return `${scope.tabId}:${scope.windowId}:${scope.documentId}:${scope.generation}:${count}:${scanning ? 1 : 0}`;
  }

  function flush() {
    scheduled = false;
    if (disposed || !pending) return;
    const message = pending;
    pending = null;
    const key = messageKey(message);
    if (key === lastSentKey) return;
    lastSentKey = key;
    void Promise.resolve(send(message)).catch(() => {
      if (lastSentKey === key) lastSentKey = "";
    });
  }

  return {
    publish(scope: QuickDocumentScope, count: number, scanning: boolean) {
      if (disposed || !Number.isSafeInteger(count) || count < 0) return;
      const next: QuickBadgeMessage = {
        type: QUICK_BADGE_MESSAGE,
        scope,
        count,
        scanning,
      };
      if (!pending && messageKey(next) === lastSentKey) return;
      pending = next;
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
    },
    reset() {
      pending = null;
      lastSentKey = "";
    },
    dispose() {
      disposed = true;
      pending = null;
      lastSentKey = "";
    },
  };
}
