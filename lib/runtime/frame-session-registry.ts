import type {
  MediaAccessState,
  PlaybackKind,
  TransportKind,
} from "../../types/media-evidence";
import {
  createFrameDiagnosticScope,
  type FrameDiagnosticIdentity,
} from "./frame-diagnostic-scope";
import type { QuickDocumentScope } from "./quick-operation";

export type FrameAuthorizationMode =
  | "same_origin_observed"
  | "explicitly_consented"
  | "uninspected_cross_origin"
  | "permission_revoked";

/**
 * Strictly metadata-only diagnostic summary for a media observation inside an
 * embedded frame. Deliberately omits full URLs, query parameters, tokens,
 * headers, and acquisition handles.
 */
export interface FrameMediaDiagnosticSummary {
  /** Frame-local opaque key (e.g. "media-1"), never a raw URL or token. */
  diagnosticId: string;
  category: "video" | "audio";
  playbackKind: PlaybackKind;
  transportKind: TransportKind;
  accessState: MediaAccessState;
  isProtected: boolean;
}

export interface FrameSessionEntry {
  identity: FrameDiagnosticIdentity;
  authorization: FrameAuthorizationMode;
  diagnostics: readonly FrameMediaDiagnosticSummary[];
  registeredAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface FrameSessionBudgetSnapshot {
  activeFrames: number;
  maxFrames: number;
  retainedDiagnostics: number;
  maxDiagnostics: number;
  retainedMetadataBytes: number;
  maxMetadataBytes: number;
  activeTasks: number;
  maxConcurrentTasks: number;
}

export interface FrameSessionSnapshot {
  parentTabId: number;
  parentWindowId: number;
  parentDocumentId: string | null;
  parentOrigin: string | null;
  frames: readonly FrameSessionEntry[];
  budget: FrameSessionBudgetSnapshot;
}

export interface FrameSessionBudgets {
  maxFrames?: number | undefined;
  maxDiagnostics?: number | undefined;
  maxMetadataBytes?: number | undefined;
  maxConcurrentTasks?: number | undefined;
  observationLifetimeMs?: number | undefined;
}

const DEFAULT_MAX_FRAMES = 8;
const DEFAULT_MAX_DIAGNOSTICS = 64;
const DEFAULT_MAX_METADATA_BYTES = 16 * 1024;
const DEFAULT_MAX_CONCURRENT_TASKS = 2;
const DEFAULT_OBSERVATION_LIFETIME_MS = 30 * 60 * 1000;

function estimateDiagnosticBytes(item: FrameMediaDiagnosticSummary): number {
  return (
    item.diagnosticId.length +
    item.category.length +
    item.playbackKind.length +
    item.transportKind.length +
    item.accessState.length +
    16
  );
}

function sameParentScope(
  a: QuickDocumentScope | null,
  b: QuickDocumentScope | null,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.tabId === b.tabId &&
    a.windowId === b.windowId &&
    a.documentId === b.documentId &&
    a.origin === b.origin &&
    a.generation === b.generation
  );
}

/**
 * View-owned lifecycle registry for independent embedded-frame diagnostics (#163).
 *
 * Security & resource invariants:
 * - Anchored to a parent document scope; parent navigation, tab switch, OFF,
 *   or disposal aborts and discards all child frame sessions immediately.
 * - Child frame navigation (documentId/origin/generation change) aborts prior
 *   frame tasks and discards stale child diagnostics.
 * - Enforces shared tab-level budgets (frame count, total diagnostic entries,
 *   metadata bytes, and concurrent tasks) — never multiplied per frame.
 * - Metadata-only: never flattens child URLs into top-document acquisition
 *   authority, never requests permissions, and never enables downloads.
 */
export function createFrameSessionRegistry(
  initialBudgets: FrameSessionBudgets = {},
) {
  const maxFrames = Math.min(
    DEFAULT_MAX_FRAMES,
    Math.max(1, initialBudgets.maxFrames ?? DEFAULT_MAX_FRAMES),
  );
  const maxDiagnostics = Math.max(
    1,
    initialBudgets.maxDiagnostics ?? DEFAULT_MAX_DIAGNOSTICS,
  );
  const maxMetadataBytes = Math.max(
    256,
    initialBudgets.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
  );
  const maxConcurrentTasks = Math.max(
    1,
    initialBudgets.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS,
  );
  const observationLifetimeMs = Math.max(
    1_000,
    initialBudgets.observationLifetimeMs ?? DEFAULT_OBSERVATION_LIFETIME_MS,
  );

  let parentScope: QuickDocumentScope | null = null;
  let diagnosticScope: ReturnType<typeof createFrameDiagnosticScope> | null =
    null;
  let activeTasks = 0;
  let totalDiagnostics = 0;
  let totalMetadataBytes = 0;

  const frames = new Map<
    number,
    {
      identity: FrameDiagnosticIdentity;
      authorization: FrameAuthorizationMode;
      diagnostics: Map<string, FrameMediaDiagnosticSummary>;
      bytes: number;
      registeredAt: number;
      updatedAt: number;
      expiresAt: number;
    }
  >();

  function clearAllFrames() {
    diagnosticScope?.dispose();
    diagnosticScope = null;
    frames.clear();
    totalDiagnostics = 0;
    totalMetadataBytes = 0;
  }

  function removeFrame(frameId: number) {
    const existing = frames.get(frameId);
    if (existing) {
      totalDiagnostics = Math.max(
        0,
        totalDiagnostics - existing.diagnostics.size,
      );
      totalMetadataBytes = Math.max(0, totalMetadataBytes - existing.bytes);
      frames.delete(frameId);
    }
    diagnosticScope?.remove(frameId);
  }

  function reconcileParent(nextParent: QuickDocumentScope | null) {
    if (sameParentScope(parentScope, nextParent)) return;
    clearAllFrames();
    parentScope = nextParent ? { ...nextParent } : null;
    if (parentScope) {
      diagnosticScope = createFrameDiagnosticScope(
        parentScope.tabId,
        parentScope.windowId,
      );
    }
  }

  function registerFrame(
    identity: FrameDiagnosticIdentity,
    authorization: FrameAuthorizationMode,
    now = Date.now(),
  ): AbortSignal | null {
    if (!parentScope || !diagnosticScope) return null;
    if (
      identity.tabId !== parentScope.tabId ||
      identity.windowId !== parentScope.windowId
    ) {
      return null;
    }
    if (!frames.has(identity.frameId) && frames.size >= maxFrames) {
      return null;
    }

    const existing = frames.get(identity.frameId);
    const sameId =
      existing &&
      existing.identity.documentId === identity.documentId &&
      existing.identity.origin === identity.origin &&
      existing.identity.generation === identity.generation;

    const signal = diagnosticScope.register(identity);
    if (!signal) return null;

    if (sameId && existing) {
      existing.authorization = authorization;
      existing.updatedAt = now;
      existing.expiresAt = now + observationLifetimeMs;
      return signal;
    }

    // Frame navigated or observer generation changed: discard stale child data.
    if (existing) {
      totalDiagnostics = Math.max(
        0,
        totalDiagnostics - existing.diagnostics.size,
      );
      totalMetadataBytes = Math.max(0, totalMetadataBytes - existing.bytes);
    }

    frames.set(identity.frameId, {
      identity: { ...identity },
      authorization,
      diagnostics: new Map(),
      bytes: 0,
      registeredAt: now,
      updatedAt: now,
      expiresAt: now + observationLifetimeMs,
    });
    return signal;
  }

  function isCurrentFrame(identity: FrameDiagnosticIdentity): boolean {
    return Boolean(diagnosticScope?.isCurrent(identity));
  }

  function recordDiagnostic(
    identity: FrameDiagnosticIdentity,
    summary: FrameMediaDiagnosticSummary,
    now = Date.now(),
  ): boolean {
    if (!isCurrentFrame(identity)) return false;
    const entry = frames.get(identity.frameId);
    if (!entry) return false;
    if (now > entry.expiresAt) {
      removeFrame(identity.frameId);
      return false;
    }

    const sanitizedId = summary.diagnosticId.slice(0, 64);
    if (!sanitizedId || /^https?:\/\//i.test(sanitizedId)) {
      // Never store raw URLs or tokens in diagnostic keys.
      return false;
    }

    const normalized: FrameMediaDiagnosticSummary = {
      ...summary,
      diagnosticId: sanitizedId,
    };

    const prev = entry.diagnostics.get(sanitizedId);
    const prevBytes = prev ? estimateDiagnosticBytes(prev) : 0;
    const nextBytes = estimateDiagnosticBytes(normalized);
    const deltaEntries = prev ? 0 : 1;
    const deltaBytes = nextBytes - prevBytes;

    if (
      totalDiagnostics + deltaEntries > maxDiagnostics ||
      totalMetadataBytes + deltaBytes > maxMetadataBytes
    ) {
      return false;
    }

    // Protection is monotonic within a frame diagnostic entry.
    if (prev?.isProtected && !normalized.isProtected) {
      normalized.isProtected = true;
      normalized.accessState = "protected";
    }

    entry.diagnostics.set(sanitizedId, normalized);
    entry.bytes += deltaBytes;
    entry.updatedAt = now;
    totalDiagnostics += deltaEntries;
    totalMetadataBytes += deltaBytes;
    return true;
  }

  function revokeOrigin(origin: string): number {
    let removed = 0;
    for (const [frameId, entry] of [...frames.entries()]) {
      if (entry.identity.origin === origin) {
        removeFrame(frameId);
        removed++;
      }
    }
    return removed;
  }

  function pruneExpired(now = Date.now()): number {
    let pruned = 0;
    for (const [frameId, entry] of [...frames.entries()]) {
      if (now >= entry.expiresAt) {
        removeFrame(frameId);
        pruned++;
      }
    }
    return pruned;
  }

  async function runBoundedTask<T>(
    identity: FrameDiagnosticIdentity,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    if (!isCurrentFrame(identity)) return null;
    if (activeTasks >= maxConcurrentTasks) return null;
    const signal = diagnosticScope?.register(identity);
    if (!signal || signal.aborted) return null;

    activeTasks++;
    try {
      const result = await task(signal);
      if (signal.aborted || !isCurrentFrame(identity)) return null;
      return result;
    } finally {
      activeTasks = Math.max(0, activeTasks - 1);
    }
  }

  function snapshot(): FrameSessionSnapshot | null {
    if (!parentScope) return null;
    return {
      parentTabId: parentScope.tabId,
      parentWindowId: parentScope.windowId,
      parentDocumentId: parentScope.documentId,
      parentOrigin: parentScope.origin,
      frames: [...frames.values()].map((entry) => ({
        identity: { ...entry.identity },
        authorization: entry.authorization,
        diagnostics: [...entry.diagnostics.values()],
        registeredAt: entry.registeredAt,
        updatedAt: entry.updatedAt,
        expiresAt: entry.expiresAt,
      })),
      budget: {
        activeFrames: frames.size,
        maxFrames,
        retainedDiagnostics: totalDiagnostics,
        maxDiagnostics,
        retainedMetadataBytes: totalMetadataBytes,
        maxMetadataBytes,
        activeTasks,
        maxConcurrentTasks,
      },
    };
  }

  function dispose() {
    clearAllFrames();
    parentScope = null;
  }

  return {
    reconcileParent,
    registerFrame,
    isCurrentFrame,
    recordDiagnostic,
    removeFrame,
    revokeOrigin,
    pruneExpired,
    runBoundedTask,
    snapshot,
    dispose,
  };
}

/**
 * Checks whether an origin already holds an explicitly granted browser host
 * permission without ever triggering a permission prompt.
 */
export async function hasExplicitOriginPermission(
  origin: string,
): Promise<boolean> {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (
      typeof chrome === "undefined" ||
      typeof chrome.permissions?.contains !== "function"
    ) {
      return false;
    }
    return await chrome.permissions.contains({
      origins: [`${parsed.origin}/*`],
    });
  } catch {
    return false;
  }
}
