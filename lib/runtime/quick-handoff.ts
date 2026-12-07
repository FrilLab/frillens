import { isWithinRasterBounds } from "../assets/dimensions";
import { isSequenceFormat } from "../assets/image-sequence";
import { detectionKey, detectionOrigin } from "../assets/quick-detection";
import { quickDocumentIdentity } from "../assets/quick-observer";
import { sanitizeLeafFilename } from "../assets/resource";
import { MAX_BATCH_FILES } from "../assets/zip";
import {
  handoffKey,
  QUICK_HANDOFF,
  type QuickDocumentScope,
  type QuickHandoff,
  type QuickHandoffExportConfig,
  type QuickOperation,
} from "./quick-operation";

const LIFETIME_MS = 60_000;
const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const VALID_OPERATIONS: ReadonlySet<QuickOperation> = new Set([
  "archive",
  "media-save",
  "media-inspect",
  "video-download",
  "hls-download",
  "dash-download",
  "live-recording",
  "media-mux",
  "raster-export",
  "model-export",
  "texture-process",
  "download-handoff",
]);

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

function validExportConfig(value: unknown): value is QuickHandoffExportConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const cfg = value as Record<string, unknown>;
  const allowedKeys = new Set([
    "safeMode",
    "verifiedOnly",
    "format",
    "quality",
    "width",
    "height",
    "variantId",
    "audioTrackId",
    "audioOnly",
    "videoOnly",
    "outputFormat",
    "filename",
  ]);
  for (const key of Object.keys(cfg)) {
    if (!allowedKeys.has(key)) return false;
  }
  if (cfg.safeMode !== undefined && typeof cfg.safeMode !== "boolean")
    return false;
  if (cfg.verifiedOnly !== undefined && typeof cfg.verifiedOnly !== "boolean")
    return false;
  if (
    cfg.format !== undefined &&
    (typeof cfg.format !== "string" || cfg.format.length > 32)
  )
    return false;
  if (
    cfg.quality !== undefined &&
    (typeof cfg.quality !== "number" ||
      !Number.isFinite(cfg.quality) ||
      cfg.quality < 0 ||
      cfg.quality > 100)
  )
    return false;
  if (
    cfg.width !== undefined &&
    (typeof cfg.width !== "number" ||
      !Number.isSafeInteger(cfg.width) ||
      cfg.width < 1 ||
      cfg.width > 16_384)
  )
    return false;
  if (
    cfg.height !== undefined &&
    (typeof cfg.height !== "number" ||
      !Number.isSafeInteger(cfg.height) ||
      cfg.height < 1 ||
      cfg.height > 16_384)
  )
    return false;
  if (
    cfg.variantId !== undefined &&
    (typeof cfg.variantId !== "string" || cfg.variantId.length > 128)
  )
    return false;
  if (
    cfg.audioTrackId !== undefined &&
    (typeof cfg.audioTrackId !== "string" || cfg.audioTrackId.length > 128)
  )
    return false;
  if (cfg.audioOnly !== undefined && typeof cfg.audioOnly !== "boolean")
    return false;
  if (cfg.videoOnly !== undefined && typeof cfg.videoOnly !== "boolean")
    return false;
  if (cfg.audioOnly && cfg.videoOnly) return false;
  if (
    cfg.outputFormat !== undefined &&
    (typeof cfg.outputFormat !== "string" || cfg.outputFormat.length > 32)
  )
    return false;
  if (
    cfg.filename !== undefined &&
    (typeof cfg.filename !== "string" ||
      cfg.filename.length === 0 ||
      cfg.filename.length > 200 ||
      cfg.filename !== sanitizeLeafFilename(cfg.filename))
  )
    return false;
  return true;
}

function validIntent(value: unknown): value is QuickHandoff {
  if (!value || typeof value !== "object") return false;
  const intent = value as Partial<QuickHandoff>;
  if (
    !validScope(intent.scope) ||
    typeof intent.operation !== "string" ||
    !VALID_OPERATIONS.has(intent.operation as QuickOperation) ||
    typeof intent.nonce !== "string" ||
    !/^[a-f0-9-]{36}$/i.test(intent.nonce) ||
    !Array.isArray(intent.sources)
  ) {
    return false;
  }

  const isRunningTransfer = intent.operation === "download-handoff";
  if (isRunningTransfer) {
    if (
      typeof intent.operationId !== "string" ||
      !/^[a-z0-9_-]{1,64}$/i.test(intent.operationId)
    ) {
      return false;
    }
    if (intent.sources.length > MAX_BATCH_FILES) return false;
  } else {
    if (
      intent.sources.length < 1 ||
      intent.sources.length >
        (intent.operation === "archive" ? MAX_BATCH_FILES : 1)
    ) {
      return false;
    }
    if (
      intent.operationId !== undefined &&
      (typeof intent.operationId !== "string" ||
        !/^[a-z0-9_-]{1,64}$/i.test(intent.operationId))
    ) {
      return false;
    }
  }

  if (
    !intent.sources.every(
      (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id),
    ) ||
    new Set(intent.sources).size !== intent.sources.length
  ) {
    return false;
  }

  if (
    intent.sequence !== undefined &&
    !(
      intent.operation === "archive" &&
      intent.sources.length >= 4 &&
      validSequenceArchive(intent.sequence)
    )
  ) {
    return false;
  }

  if (
    intent.exportConfig !== undefined &&
    !validExportConfig(intent.exportConfig)
  ) {
    return false;
  }

  return true;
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

export function offerRunningOperationHandoff(params: {
  windowId: number;
  scope: QuickDocumentScope | null | undefined;
  operationId: string;
  openSidePanel: (windowId: number) => Promise<void>;
  onError: () => void;
}): void {
  const { windowId, scope, operationId, openSidePanel, onError } = params;
  if (!scope) {
    void openSidePanel(windowId).catch(onError);
    return;
  }
  const intent: QuickHandoff = {
    scope,
    operation: "download-handoff",
    operationId,
    sources: [],
    nonce: crypto.randomUUID(),
  };
  const offered = chrome.runtime.sendMessage({
    type: QUICK_HANDOFF,
    action: "offer",
    intent,
  });
  void openSidePanel(windowId).catch(async () => {
    await offered.catch(() => {});
    void chrome.runtime
      .sendMessage({
        type: QUICK_HANDOFF,
        action: "cancel",
        tabId: scope.tabId,
        nonce: intent.nonce,
      })
      .catch(() => {});
    onError();
  });
}
