import { isWithinRasterBounds } from "../assets/dimensions";
import { isSequenceFormat } from "../assets/image-sequence";
import { detectionKey, detectionOrigin } from "../assets/quick-detection";
import { quickDocumentIdentity } from "../assets/quick-observer";
import { sanitizeLeafFilename } from "../assets/resource";
import { MAX_BATCH_FILES } from "../assets/zip";
import {
  handoffKey,
  type QuickDocumentScope,
  type QuickHandoff,
} from "./quick-operation";

const LIFETIME_MS = 60_000;
const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validScope(value: unknown): value is QuickDocumentScope {
  if (!value || typeof value !== "object") return false;
  const scope = value as Partial<QuickDocumentScope>;
  return (
    isId(scope.tabId) &&
    isId(scope.windowId) &&
    typeof scope.documentId === "string" &&
    /^[a-f0-9-]{1,64}$/i.test(scope.documentId) &&
    typeof scope.origin === "string" &&
    typeof scope.href === "string" &&
    scope.href.length <= 8192 &&
    detectionOrigin(scope.href) === scope.origin &&
    typeof scope.generation === "string" &&
    /^[a-f0-9]{32}$/.test(scope.generation)
  );
}

function validSequenceArchive(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const sequence = value as Partial<NonNullable<QuickHandoff["sequence"]>>;
  const { name, format, width, height } = sequence;
  return (
    typeof name === "string" &&
    name === sanitizeLeafFilename(name) &&
    Boolean(format && isSequenceFormat(format)) &&
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    isWithinRasterBounds({ width, height })
  );
}

function validIntent(value: unknown): value is QuickHandoff {
  if (!value || typeof value !== "object") return false;
  const intent = value as Partial<QuickHandoff>;
  return (
    validScope(intent.scope) &&
    (intent.operation === "archive" ||
      intent.operation === "media-save" ||
      intent.operation === "media-inspect") &&
    typeof intent.nonce === "string" &&
    /^[a-f0-9-]{36}$/i.test(intent.nonce) &&
    Array.isArray(intent.sources) &&
    intent.sources.length >= 1 &&
    intent.sources.length <=
      (intent.operation === "archive" ? MAX_BATCH_FILES : 1) &&
    intent.sources.every(
      (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id),
    ) &&
    new Set(intent.sources).size === intent.sources.length &&
    (intent.sequence === undefined ||
      (intent.operation === "archive" &&
        intent.sources.length >= 4 &&
        validSequenceArchive(intent.sequence)))
  );
}

function sameScope(a: QuickDocumentScope, b: QuickDocumentScope) {
  return (
    a.tabId === b.tabId &&
    a.windowId === b.windowId &&
    a.documentId === b.documentId &&
    a.origin === b.origin &&
    a.href === b.href &&
    a.generation === b.generation
  );
}

export function createQuickHandoffController() {
  const pending = new Map<number, Promise<unknown>>();

  function queue<T>(tabId: number, work: () => Promise<T>) {
    const previous = pending.get(tabId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    pending.set(tabId, next);
    const cleanup = () => {
      if (pending.get(tabId) === next) pending.delete(tabId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  async function current(scope: QuickDocumentScope) {
    const { tabId, windowId, documentId, origin, href, generation } = scope;
    const key = detectionKey(tabId);
    const optedIn = await chrome.storage.session.get(key);
    if (optedIn[key] !== origin) return false;
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active || tab.windowId !== windowId || tab.url !== href)
      return false;
    const [result] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      world: "ISOLATED",
      func: quickDocumentIdentity,
      args: [origin],
    });
    return (
      result?.frameId === 0 &&
      result.documentId === documentId &&
      result.result?.generation === generation &&
      result.result.href === href
    );
  }

  async function stored(tabId: number) {
    const key = handoffKey(tabId);
    const values = await chrome.storage.session.get(key);
    const value = values[key] as
      | { intent?: unknown; expires?: number }
      | undefined;
    if (!value) return null;
    if (
      !validIntent(value.intent) ||
      !Number.isFinite(value.expires) ||
      (value.expires ?? 0) <= Date.now()
    ) {
      await chrome.storage.session.remove(key);
      return null;
    }
    return value.intent;
  }

  return {
    offer(value: unknown) {
      if (!validIntent(value)) return Promise.resolve(false);
      const { scope } = value;
      return queue(scope.tabId, async () => {
        if (!(await current(scope))) return false;
        await chrome.storage.session.set({
          [handoffKey(scope.tabId)]: {
            intent: value,
            expires: Date.now() + LIFETIME_MS,
          },
        });
        return true;
      });
    },
    consume(value: unknown) {
      if (!validScope(value)) return Promise.resolve(null);
      return queue(value.tabId, async () => {
        const intent = await stored(value.tabId);
        if (
          !intent ||
          !sameScope(intent.scope, value) ||
          !(await current(value))
        )
          return null;
        await chrome.storage.session.remove(handoffKey(value.tabId));
        return intent;
      });
    },
    cancel(tabId: unknown, nonce: unknown) {
      if (!isId(tabId) || typeof nonce !== "string") return Promise.resolve();
      return queue(tabId, async () => {
        if ((await stored(tabId))?.nonce === nonce)
          await chrome.storage.session.remove(handoffKey(tabId));
      });
    },
    clear(tabId: number) {
      return queue(tabId, () =>
        chrome.storage.session.remove(handoffKey(tabId)),
      );
    },
  };
}
