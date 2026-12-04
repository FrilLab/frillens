import {
  assetSourceId,
  type QuickDocumentScope,
} from "../runtime/quick-operation";

const DOWNLOAD_SLOTS = 16;

function slotKey(tabId: number, slot: number) {
  return `quick-download:${tabId}:${slot}`;
}

export function clearQuickDownloads(tabId: number) {
  return chrome.storage.session.remove(
    Array.from({ length: DOWNLOAD_SLOTS }, (_, slot) => slotKey(tabId, slot)),
  );
}

export async function quickDownloadKey(
  scope: QuickDocumentScope,
  source: string,
) {
  const identity = await assetSourceId(
    JSON.stringify([
      scope.origin,
      scope.documentId,
      scope.generation,
      scope.href,
      source,
    ]),
  );
  return {
    identity,
    key: slotKey(
      scope.tabId,
      Number.parseInt(identity.slice(0, 2), 16) % DOWNLOAD_SLOTS,
    ),
  };
}

export function storedQuickDownload(
  value: unknown,
  expected: string,
): number | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { identity?: unknown; id?: unknown };
  return record.identity === expected &&
    typeof record.id === "number" &&
    Number.isSafeInteger(record.id) &&
    record.id >= 0
    ? record.id
    : null;
}
