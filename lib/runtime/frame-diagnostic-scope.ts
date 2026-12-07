/**
 * View-owned identity registry for metadata-only frame diagnostics.
 *
 * This is not a browser permission check or an asset acquisition authority.
 * A future browser adapter must establish actual document identity and
 * authorization independently. No URL paths, query strings or bodies belong
 * in this registry. It deliberately provides no injection or download API.
 */
export interface FrameDiagnosticIdentity {
  tabId: number;
  windowId: number;
  frameId: number;
  documentId: string;
  origin: string;
  generation: string;
}

const MAX_FRAMES = 8;
const MAX_ID_LENGTH = 128;

function validIdentity(value: FrameDiagnosticIdentity): boolean {
  const validId = (id: number) => Number.isSafeInteger(id) && id >= 0;
  try {
    const url = new URL(value.origin);
    return (
      validId(value.tabId) &&
      validId(value.windowId) &&
      validId(value.frameId) &&
      value.frameId > 0 &&
      value.documentId.length > 0 &&
      value.documentId.length <= MAX_ID_LENGTH &&
      /^[a-f0-9]{32}$/.test(value.generation) &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === value.origin
    );
  } catch {
    return false;
  }
}

function sameIdentity(
  left: FrameDiagnosticIdentity,
  right: FrameDiagnosticIdentity,
): boolean {
  return (
    left.tabId === right.tabId &&
    left.windowId === right.windowId &&
    left.frameId === right.frameId &&
    left.documentId === right.documentId &&
    left.origin === right.origin &&
    left.generation === right.generation
  );
}

/** Each registry belongs to a single active view and parent observation. */
export function createFrameDiagnosticScope(tabId: number, windowId: number) {
  const entries = new Map<
    number,
    {
      identity: FrameDiagnosticIdentity;
      controller: AbortController;
    }
  >();
  let disposed = false;

  function remove(frameId: number) {
    const entry = entries.get(frameId);
    entries.delete(frameId);
    entry?.controller.abort();
  }

  return {
    register(identity: FrameDiagnosticIdentity): AbortSignal | null {
      if (
        disposed ||
        identity.tabId !== tabId ||
        identity.windowId !== windowId ||
        !validIdentity(identity)
      )
        return null;
      const existing = entries.get(identity.frameId);
      if (existing && sameIdentity(existing.identity, identity)) {
        return existing.controller.signal;
      }
      if (!existing && entries.size >= MAX_FRAMES) return null;
      remove(identity.frameId);
      if (disposed || entries.has(identity.frameId)) return null;
      const controller = new AbortController();
      entries.set(identity.frameId, {
        identity: { ...identity },
        controller,
      });
      return controller.signal;
    },
    isCurrent(identity: FrameDiagnosticIdentity): boolean {
      const entry = entries.get(identity.frameId);
      return (
        !disposed &&
        !!entry &&
        !entry.controller.signal.aborted &&
        sameIdentity(entry.identity, identity)
      );
    },
    remove,
    dispose() {
      disposed = true;
      for (const frameId of [...entries.keys()]) remove(frameId);
    },
  };
}
