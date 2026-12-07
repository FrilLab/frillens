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
  readonly identity: Readonly<FrameDiagnosticIdentity>;
  readonly authorization: FrameAuthorizationMode;
  readonly diagnostics: readonly Readonly<FrameMediaDiagnosticSummary>[];
  readonly registeredAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export interface FrameSessionBudgetSnapshot {
  readonly activeFrames: number;
  readonly maxFrames: number;
  readonly retainedDiagnostics: number;
  readonly maxDiagnostics: number;
  readonly retainedMetadataBytes: number;
  readonly maxMetadataBytes: number;
  readonly activeTasks: number;
  readonly maxConcurrentTasks: number;
}

export interface FrameSessionSnapshot {
  readonly parentTabId: number;
  readonly parentWindowId: number;
  readonly parentDocumentId: string | null;
  readonly parentOrigin: string | null;
  readonly frames: readonly Readonly<FrameSessionEntry>[];
  readonly budget: Readonly<FrameSessionBudgetSnapshot>;
}

export interface FrameSessionBudgets {
  maxFrames?: number | undefined;
  maxDiagnostics?: number | undefined;
  maxMetadataBytes?: number | undefined;
  maxConcurrentTasks?: number | undefined;
  observationLifetimeMs?: number | undefined;
}

export type FrameSessionRegistry = ReturnType<
  typeof createFrameSessionRegistry
>;

const DEFAULT_MAX_FRAMES = 8;
const DEFAULT_MAX_DIAGNOSTICS = 64;
const DEFAULT_MAX_METADATA_BYTES = 16 * 1024;
const DEFAULT_MAX_CONCURRENT_TASKS = 2;
const DEFAULT_OBSERVATION_LIFETIME_MS = 30 * 60 * 1000;
const SAFE_DIAGNOSTIC_ID = /^[a-z0-9][a-z0-9:_-]{0,63}$/i;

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
 * - Enforces real expiration on every access and shared tab-level budgets
 *   (frame count, total diagnostic entries, metadata bytes, and concurrent tasks).
 * - Metadata-only: never flattens child URLs into top-document acquisition
 *   authority, never requests permissions, and never enables downloads.
 * - Returns immutable frozen snapshots.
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
    pruneExpired(now);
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

  function isCurrentFrame(
    identity: FrameDiagnosticIdentity,
    now = Date.now(),
  ): boolean {
    pruneExpired(now);
    return Boolean(diagnosticScope?.isCurrent(identity));
  }

  function recordDiagnostic(
    identity: FrameDiagnosticIdentity,
    summary: FrameMediaDiagnosticSummary,
    now = Date.now(),
  ): boolean {
    pruneExpired(now);
    if (!diagnosticScope?.isCurrent(identity)) return false;
    const entry = frames.get(identity.frameId);
    if (!entry) return false;
    if (now >= entry.expiresAt) {
      removeFrame(identity.frameId);
      return false;
    }

    const sanitizedId = summary.diagnosticId.trim();
    if (!SAFE_DIAGNOSTIC_ID.test(sanitizedId)) {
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

  function retainOnlyFrames(activeFrameIds: ReadonlySet<number>): number {
    let removed = 0;
    for (const frameId of [...frames.keys()]) {
      if (!activeFrameIds.has(frameId)) {
        removeFrame(frameId);
        removed++;
      }
    }
    return removed;
  }

  async function runBoundedTask<T>(
    identity: FrameDiagnosticIdentity,
    task: (signal: AbortSignal) => Promise<T>,
    now = Date.now(),
  ): Promise<T | null> {
    if (!isCurrentFrame(identity, now)) return null;
    if (activeTasks >= maxConcurrentTasks) return null;
    const signal = diagnosticScope?.register(identity);
    if (!signal || signal.aborted) return null;

    activeTasks++;
    try {
      const result = await task(signal);
      if (signal.aborted || !isCurrentFrame(identity, now)) return null;
      return result;
    } finally {
      activeTasks = Math.max(0, activeTasks - 1);
    }
  }

  function snapshot(now = Date.now()): FrameSessionSnapshot | null {
    pruneExpired(now);
    if (!parentScope) return null;
    return Object.freeze({
      parentTabId: parentScope.tabId,
      parentWindowId: parentScope.windowId,
      parentDocumentId: parentScope.documentId,
      parentOrigin: parentScope.origin,
      frames: Object.freeze(
        [...frames.values()].map((entry) =>
          Object.freeze({
            identity: Object.freeze({ ...entry.identity }),
            authorization: entry.authorization,
            diagnostics: Object.freeze(
              [...entry.diagnostics.values()].map((d) =>
                Object.freeze({ ...d }),
              ),
            ),
            registeredAt: entry.registeredAt,
            updatedAt: entry.updatedAt,
            expiresAt: entry.expiresAt,
          }),
        ),
      ),
      budget: Object.freeze({
        activeFrames: frames.size,
        maxFrames,
        retainedDiagnostics: totalDiagnostics,
        maxDiagnostics,
        retainedMetadataBytes: totalMetadataBytes,
        maxMetadataBytes,
        activeTasks,
        maxConcurrentTasks,
      }),
    });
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
    retainOnlyFrames,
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

interface RawChildFramePayload {
  origin: string;
  media: FrameMediaDiagnosticSummary[];
}

/**
 * Self-contained isolated-world function executed only in child frames whose
 * origin is explicitly in `allowedOrigins` (same-origin parent by default,
 * plus any explicitly user-consented child origins). Returns strictly
 * metadata-only media diagnostics (zero URLs, query strings, tokens, headers,
 * or bodies). Top document and unapproved origins return null immediately.
 */
export function collectChildFrameDiagnostics(
  allowedOrigins: readonly string[],
): RawChildFramePayload | null {
  try {
    if (window === window.top) return null;
    const origin = location.origin;
    if (
      !/^https?:\/\//i.test(origin) ||
      !Array.isArray(allowedOrigins) ||
      !allowedOrigins.includes(origin)
    ) {
      return null;
    }
    const nodes = document.querySelectorAll("video, audio");
    const media: FrameMediaDiagnosticSummary[] = [];
    const limit = Math.min(nodes.length, 16);
    for (let i = 0; i < limit; i++) {
      const node = nodes[i] as HTMLMediaElement | undefined;
      if (!node) continue;
      const category = node.localName === "audio" ? "audio" : "video";
      const isProtected = Boolean(node.mediaKeys);
      const src = node.currentSrc || node.getAttribute("src") || "";
      const isHttp = /^https?:\/\//i.test(src);
      const isMediaStream =
        typeof MediaStream !== "undefined" &&
        node.srcObject instanceof MediaStream;
      const playbackKind: PlaybackKind = isMediaStream
        ? "media_stream"
        : isHttp
          ? "native"
          : "unknown";
      const transportKind: TransportKind = isHttp ? "http" : "unknown";
      const accessState: MediaAccessState = isProtected
        ? "protected"
        : isHttp
          ? "observed"
          : "unresolved";
      media.push({
        diagnosticId: `media-${i + 1}`,
        category,
        playbackKind,
        transportKind,
        accessState,
        isProtected,
      });
    }
    return { origin, media };
  } catch {
    return null;
  }
}

/**
 * Synchronizes browser-verified child-frame metadata diagnostics into a
 * `FrameSessionRegistry` for the active parent document scope.
 *
 * Security & consent invariants:
 * - Never requests permissions (`chrome.permissions.request` is never called).
 * - Uses browser-returned `frameId` and `documentId` from `executeScript`.
 * - Browser host permission alone does NOT establish independent user consent:
 *   cross-origin child frames require BOTH explicit user consent in
 *   `explicitlyConsentedOrigins` AND an already-granted browser host permission.
 * - Removed frames are pruned; navigated child frames abort prior work.
 */
export async function syncAuthorizedChildFrames(params: {
  registry: FrameSessionRegistry;
  parentScope: QuickDocumentScope;
  coverage?:
    | { sameOriginFrames?: number; skippedCrossOriginFrames?: number }
    | undefined;
  /** Origins explicitly consented by the user for frame diagnostics in this session. */
  explicitlyConsentedOrigins?: ReadonlySet<string> | undefined;
  signal: AbortSignal;
}): Promise<void> {
  const {
    registry,
    parentScope,
    coverage,
    explicitlyConsentedOrigins,
    signal,
  } = params;
  if (
    coverage &&
    (coverage.sameOriginFrames ?? 0) === 0 &&
    (!explicitlyConsentedOrigins || explicitlyConsentedOrigins.size === 0)
  ) {
    registry.retainOnlyFrames(new Set());
    return;
  }
  if (
    signal.aborted ||
    typeof chrome === "undefined" ||
    typeof chrome.scripting?.executeScript !== "function"
  ) {
    return;
  }

  const allowedOrigins = [
    parentScope.origin,
    ...(explicitlyConsentedOrigins ? [...explicitlyConsentedOrigins] : []),
  ];

  let results: chrome.scripting.InjectionResult<RawChildFramePayload | null>[];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: parentScope.tabId, allFrames: true },
      world: "ISOLATED",
      func: collectChildFrameDiagnostics,
      args: [allowedOrigins],
    });
  } catch {
    return;
  }
  if (signal.aborted || !Array.isArray(results)) return;

  const seenFrameIds = new Set<number>();
  const now = Date.now();

  for (const res of results) {
    if (signal.aborted) return;
    if (
      typeof res.frameId !== "number" ||
      res.frameId <= 0 ||
      typeof res.documentId !== "string" ||
      !res.documentId ||
      !res.result ||
      typeof res.result.origin !== "string"
    ) {
      continue;
    }

    const origin = res.result.origin;
    let authorization: FrameAuthorizationMode;
    if (origin === parentScope.origin) {
      authorization = "same_origin_observed";
    } else if (
      explicitlyConsentedOrigins?.has(origin) &&
      (await hasExplicitOriginPermission(origin))
    ) {
      authorization = "explicitly_consented";
    } else {
      // Browser host permission alone never establishes independent user consent.
      continue;
    }
    if (signal.aborted) return;

    const identity: FrameDiagnosticIdentity = {
      tabId: parentScope.tabId,
      windowId: parentScope.windowId,
      frameId: res.frameId,
      documentId: res.documentId,
      origin,
      generation: parentScope.generation,
    };

    const frameSignal = registry.registerFrame(identity, authorization, now);
    if (!frameSignal || frameSignal.aborted) continue;
    seenFrameIds.add(res.frameId);

    const list = Array.isArray(res.result.media)
      ? res.result.media.slice(0, 16)
      : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      registry.recordDiagnostic(identity, item, now);
    }
  }

  registry.retainOnlyFrames(seenFrameIds);
}

/**
 * Revokes all tracked child frames matching any revoked permission origin patterns.
 */
export function revokeRemovedPermissionOrigins(
  registry: FrameSessionRegistry,
  removedOrigins: readonly string[] | undefined,
): number {
  if (!removedOrigins?.length) return 0;
  let removed = 0;
  for (const pattern of removedOrigins) {
    if (pattern === "http://*/*" || pattern === "https://*/*") {
      const snap = registry.snapshot();
      const scheme = pattern.startsWith("https:") ? "https:" : "http:";
      for (const frame of snap?.frames ?? []) {
        if (frame.identity.origin.startsWith(scheme)) {
          removed += registry.revokeOrigin(frame.identity.origin);
        }
      }
      continue;
    }
    try {
      const origin = new URL(pattern.replace(/\*$/, "")).origin;
      removed += registry.revokeOrigin(origin);
    } catch {
      // Ignore non-URL patterns
    }
  }
  return removed;
}
