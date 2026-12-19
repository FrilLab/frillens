import type { Asset, HostAccessGroup } from "../../types/asset";
import {
  hostPermissionPattern,
  isExactHostPermissionPattern,
} from "../runtime/http-url";
import { listGrantedHostPermissions } from "../runtime/quick-access";
import type { QuickDocumentScope } from "../runtime/quick-operation";
import type { OperationScope } from "../runtime/session";
import { assetTrust, assetVerificationState } from "./asset-trust";
import {
  buildHostAccessGroups,
  deriveAcquisitionState,
  isRetryableAfterHostGrant,
  isRetryableUnavailable,
} from "./host-access";
import { hasHostPermission } from "./resource-reader";
import type { createVerificationScheduler } from "./verification-scheduler";

const MAX_HOST_RETRIES_PER_ASSET = 3;

export interface PopupHostAccessContext {
  scope: OperationScope;
  assets: Map<number, Asset>;
  permissionOrigins: ReadonlyMap<number, string>;
  readCache: ReadonlyMap<number, unknown>;
  previewVerifications: ReadonlyMap<number, unknown>;
  previewVerificationAttempts: Set<number>;
  getScanned: () => boolean;
  getActiveOrigin: () => string | null;
  getDocumentScope: () => QuickDocumentScope | null;
  getScheduler: () => ReturnType<typeof createVerificationScheduler> | null;
  assertCurrentDocument: (
    document: QuickDocumentScope,
    signal: AbortSignal,
  ) => Promise<void>;
  emitAssets: () => void;
}

export function createPopupHostAccessController(ctx: PopupHostAccessContext) {
  const grantedHosts = new Set<string>();
  const deniedHosts = new Set<string>();
  const revokedHosts = new Set<string>();
  const retryingHosts = new Set<string>();
  const hostControllers = new Map<string, AbortController>();
  const retryCounts = new Map<number, number>();
  const activeReverifications = new Set<string>();

  function clear() {
    for (const controller of hostControllers.values()) controller.abort();
    hostControllers.clear();
    grantedHosts.clear();
    deniedHosts.clear();
    revokedHosts.clear();
    retryingHosts.clear();
    retryCounts.clear();
    activeReverifications.clear();
  }

  function signalForHost(
    pattern: string | null | undefined,
    parentSignal: AbortSignal,
  ): AbortSignal {
    if (!pattern || !isExactHostPermissionPattern(pattern)) return parentSignal;
    let controller = hostControllers.get(pattern);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      hostControllers.set(pattern, controller);
    }
    return AbortSignal.any([parentSignal, controller.signal]);
  }

  function markGranted(pattern: string) {
    if (!isExactHostPermissionPattern(pattern)) return;
    grantedHosts.add(pattern);
    deniedHosts.delete(pattern);
    revokedHosts.delete(pattern);
    const existing = hostControllers.get(pattern);
    if (existing?.signal.aborted) {
      hostControllers.set(pattern, new AbortController());
    }
  }

  function markHostGranted(pattern: string) {
    if (!ctx.getScanned() || !isExactHostPermissionPattern(pattern)) return;
    markGranted(pattern);
    ctx.emitAssets();
  }

  function syncAcquisitionStates(): {
    hostGroups: HostAccessGroup[];
    grantedHostPatterns: string[];
  } {
    const activeRetrying = new Set<string>();
    for (const [id, item] of ctx.assets) {
      const pattern = ctx.permissionOrigins.get(id) ?? null;
      const permissionGranted = Boolean(pattern && grantedHosts.has(pattern));
      const permissionDenied = Boolean(pattern && deniedHosts.has(pattern));
      const permissionRevoked = Boolean(pattern && revokedHosts.has(pattern));
      const nextState = deriveAcquisitionState(item, {
        permissionPattern: pattern,
        permissionGranted,
        permissionDenied,
        permissionRevoked,
      });
      if (item.acquisitionState !== nextState) {
        ctx.assets.set(id, { ...item, acquisitionState: nextState });
      }
      if (
        pattern &&
        retryingHosts.has(pattern) &&
        assetVerificationState(item) === "verifying"
      ) {
        activeRetrying.add(pattern);
      }
    }
    for (const pattern of [...retryingHosts]) {
      if (!activeRetrying.has(pattern)) {
        const hasPending = [...ctx.assets.values()].some(
          (item) =>
            ctx.permissionOrigins.get(item.id) === pattern &&
            assetVerificationState(item) === "pending",
        );
        if (!hasPending) retryingHosts.delete(pattern);
      }
    }
    const hostGroups = buildHostAccessGroups({
      assets: [...ctx.assets.values()],
      assetHostPattern: (id) => ctx.permissionOrigins.get(id) ?? null,
      grantedPatterns: grantedHosts,
      deniedPatterns: deniedHosts,
      revokedPatterns: revokedHosts,
      retryingPatterns: retryingHosts,
    });
    return {
      hostGroups,
      grantedHostPatterns: [...grantedHosts].sort(),
    };
  }

  async function syncObservedGrants(
    isCurrent: () => boolean,
  ): Promise<string[]> {
    const candidates = [...new Set(ctx.permissionOrigins.values())];
    const granted = await listGrantedHostPermissions(candidates);
    if (!isCurrent()) return [];
    grantedHosts.clear();
    for (const pattern of granted) {
      grantedHosts.add(pattern);
      deniedHosts.delete(pattern);
      revokedHosts.delete(pattern);
    }
    return granted;
  }

  function prepareAssetForRetry(asset: Asset): Asset {
    const {
      status: _status,
      diagnostic: _diagnostic,
      advancedThumbnailStatus: _thumbStatus,
      acquisitionState: _acquisitionState,
      ...rest
    } = asset;
    return {
      ...rest,
      ...(asset.svgDependencyStatus && asset.svgDependencyStatus !== "resolved"
        ? { svgDependencyStatus: "awaiting_dependency" as const }
        : {}),
      revision: (asset.revision ?? 0) + 1,
    };
  }

  function queueEligible(
    ids: number[],
    pattern: string | undefined,
    priorityIds?: readonly number[],
  ): number {
    const admitted = ctx.getScheduler()?.requeue(ids, priorityIds) ?? [];
    for (const id of admitted) {
      ctx.previewVerificationAttempts.delete(id);
      const asset = ctx.assets.get(id);
      if (asset) ctx.assets.set(id, prepareAssetForRetry(asset));
      retryCounts.set(id, (retryCounts.get(id) ?? 0) + 1);
    }
    if (pattern && admitted.length > 0) retryingHosts.add(pattern);
    if (admitted.length > 0) ctx.emitAssets();
    return admitted.length;
  }

  async function reverifyHost(
    pattern: string,
    priorityIds?: readonly number[],
  ): Promise<number> {
    if (!ctx.getScanned() || !isExactHostPermissionPattern(pattern)) return 0;
    if (activeReverifications.has(pattern)) return 0;
    activeReverifications.add(pattern);
    const op = ctx.scope.begin();
    const currentScope = ctx.getDocumentScope();
    try {
      if (!(await hasHostPermission(pattern)) || !op.isCurrent()) return 0;
      if (currentScope) {
        await ctx.assertCurrentDocument(currentScope, op.signal);
      }
      if (!op.isCurrent() || currentScope !== ctx.getDocumentScope()) return 0;
      markGranted(pattern);
      ctx.emitAssets();
      const eligible: number[] = [];
      for (const [id, asset] of ctx.assets) {
        if (ctx.readCache.has(id) || ctx.previewVerifications.has(id)) continue;
        const count = retryCounts.get(id) ?? 0;
        if (count >= MAX_HOST_RETRIES_PER_ASSET) continue;
        if (
          !isRetryableAfterHostGrant(
            asset,
            ctx.permissionOrigins.get(id),
            pattern,
          )
        ) {
          continue;
        }
        eligible.push(id);
      }
      return queueEligible(eligible, pattern, priorityIds);
    } catch {
      return 0;
    } finally {
      activeReverifications.delete(pattern);
      op.cancel();
    }
  }

  async function retryUnavailable(
    pattern?: string,
    priorityIds?: readonly number[],
  ): Promise<number> {
    if (!ctx.getScanned()) return 0;
    if (pattern && !isExactHostPermissionPattern(pattern)) return 0;
    const op = ctx.scope.begin();
    const currentScope = ctx.getDocumentScope();
    try {
      if (pattern && !(await hasHostPermission(pattern))) return 0;
      if (!op.isCurrent()) return 0;
      if (currentScope) {
        await ctx.assertCurrentDocument(currentScope, op.signal);
      }
      if (!op.isCurrent() || currentScope !== ctx.getDocumentScope()) return 0;
      const eligible: number[] = [];
      for (const [id, asset] of ctx.assets) {
        if (ctx.readCache.has(id) || ctx.previewVerifications.has(id)) continue;
        const assetPattern = ctx.permissionOrigins.get(id) ?? null;
        if (pattern && assetPattern !== pattern) continue;
        const count = retryCounts.get(id) ?? 0;
        if (count >= MAX_HOST_RETRIES_PER_ASSET) continue;
        const granted = Boolean(assetPattern && grantedHosts.has(assetPattern));
        if (!isRetryableUnavailable(asset, assetPattern, granted)) continue;
        eligible.push(id);
      }
      return eligible.length > 0
        ? queueEligible(eligible, pattern, priorityIds)
        : 0;
    } catch {
      return 0;
    } finally {
      op.cancel();
    }
  }

  function recordHostDenied(pattern: string) {
    if (!ctx.getScanned() || !isExactHostPermissionPattern(pattern)) return;
    grantedHosts.delete(pattern);
    retryingHosts.delete(pattern);
    deniedHosts.add(pattern);
    ctx.emitAssets();
  }

  async function syncHostPermissionsAdded(
    origins: readonly string[],
    priorityIds?: readonly number[],
  ): Promise<number> {
    if (!ctx.getScanned()) return 0;
    let total = 0;
    for (const origin of origins) {
      if (isExactHostPermissionPattern(origin)) {
        total += await reverifyHost(origin, priorityIds);
      }
    }
    return total;
  }

  async function syncHostPermissionsRemoved(
    origins: readonly string[],
  ): Promise<boolean> {
    if (!ctx.getScanned()) return false;
    const activeOrigin = ctx.getActiveOrigin();
    const pagePattern = activeOrigin
      ? hostPermissionPattern(`${activeOrigin}/`)
      : null;
    if (
      pagePattern &&
      origins.some(
        (origin) =>
          origin === pagePattern ||
          origin === "http://*/*" ||
          origin === "https://*/*" ||
          origin === "<all_urls>",
      )
    ) {
      return false;
    }
    let affected = false;
    for (const pattern of origins) {
      if (!isExactHostPermissionPattern(pattern)) continue;
      const hadGrant = grantedHosts.delete(pattern);
      retryingHosts.delete(pattern);
      const controller = hostControllers.get(pattern);
      if (controller) {
        controller.abort();
        hostControllers.delete(pattern);
      }
      if (hadGrant) affected = true;
      for (const [id, item] of ctx.assets) {
        if (ctx.permissionOrigins.get(id) !== pattern) continue;
        affected = true;
        // Never downgrade or mark previously validated bytes as malicious on revocation.
        if (assetTrust(item) === "verified" || assetTrust(item) === "unsafe") {
          continue;
        }
        revokedHosts.add(pattern);
        ctx.assets.set(id, {
          ...item,
          ...(item.status === "loading"
            ? {
                status: "source_unavailable",
                diagnostic: item.diagnostic ?? {
                  stage: "network_acquisition",
                  status: "source_unavailable",
                  reason: "permission_revoked",
                },
              }
            : {}),
          acquisitionState: "permission_revoked",
        });
      }
    }
    if (affected) ctx.emitAssets();
    return true;
  }

  async function refreshHostPermissions(): Promise<string[]> {
    const op = ctx.scope.begin();
    try {
      const granted = await syncObservedGrants(op.isCurrent);
      if (op.isCurrent() && ctx.getScanned()) ctx.emitAssets();
      return granted;
    } finally {
      op.cancel();
    }
  }

  function permissionOrigin(asset: Asset): string | null {
    const current = ctx.assets.get(asset.id);
    if (!current) return null;
    const pattern = ctx.permissionOrigins.get(asset.id) ?? null;
    if (!pattern || grantedHosts.has(pattern)) return null;
    const state = current.acquisitionState;
    if (
      state === "permission_required" ||
      state === "permission_denied" ||
      state === "permission_revoked"
    ) {
      return pattern;
    }
    return null;
  }

  return {
    clear,
    signalForHost,
    markGranted,
    markHostGranted,
    syncAcquisitionStates,
    syncObservedGrants,
    reverifyHost,
    retryUnavailable,
    recordHostDenied,
    syncHostPermissionsAdded,
    syncHostPermissionsRemoved,
    refreshHostPermissions,
    permissionOrigin,
  };
}
