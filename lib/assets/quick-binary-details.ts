import {
  assetSourceId,
  type QuickDocumentScope,
} from "../runtime/quick-operation";
import type { BinaryDetails } from "./binary-inspection";
import { MAX_ASSET_BYTES } from "./resource";

const CACHE_SLOTS = 16;
const POLICY = 3;

function slotKey(tabId: number, slot: number) {
  return `quick-binary:${tabId}:${slot}`;
}

export function clearQuickBinaryDetails(tabId: number) {
  return chrome.storage.session.remove(
    Array.from({ length: CACHE_SLOTS }, (_, slot) => slotKey(tabId, slot)),
  );
}

export async function inspectQuickBinaryDetails(
  scope: QuickDocumentScope | null,
  blob: Blob,
  signal: AbortSignal,
  inspect: () => Promise<BinaryDetails>,
): Promise<BinaryDetails> {
  if (
    !scope ||
    blob.size === 0 ||
    blob.size > MAX_ASSET_BYTES ||
    blob.type === "image/svg+xml"
  )
    return inspect();

  // The caller has already passed the usual acquisition checks. The cache
  // reuses detail analysis of exact captured bytes within this document only.
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
  );
  signal.throwIfAborted();
  const slot = (bytes[0] ?? 0) % CACHE_SLOTS;
  const key = slotKey(scope.tabId, slot);
  const identity = await assetSourceId(
    JSON.stringify([
      POLICY,
      scope.origin,
      scope.documentId,
      scope.generation,
      scope.href,
      blob.type,
      blob.size,
      [...bytes],
    ]),
  );
  const stored = await chrome.storage.session.get(key).catch(() => null);
  signal.throwIfAborted();
  const record = stored?.[key] as
    | { identity?: unknown; details?: BinaryDetails }
    | undefined;
  if (record?.identity === identity && record.details) return record.details;

  const details = await inspect();
  signal.throwIfAborted();
  if (Object.keys(details).length && JSON.stringify(details).length <= 2048)
    await chrome.storage.session
      .set({ [key]: { identity, details } })
      .catch(() => {});
  return details;
}
