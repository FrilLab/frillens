import type { Asset } from "../../types/asset";
import { assetTrust } from "./asset-trust";
import { summarizeAssetCounts } from "./host-access";
import type { PopupVerificationDiagnostics } from "./popup-state";
import type { VerificationSchedulerStats } from "./verification-scheduler";

export function buildVerificationDiagnostics(input: {
  assets: Iterable<Asset>;
  schedulerStats: VerificationSchedulerStats | null;
  scanStartedAt: number;
  spriteSourceRequests: number;
  duplicateAcquisitions: number;
  now?: number;
}): PopupVerificationDiagnostics {
  const list = [...input.assets];
  const counts = summarizeAssetCounts(list);
  const completedVerifications = list.filter(
    (asset) =>
      assetTrust(asset) === "verified" ||
      (asset.status === "ready" && asset.advancedMetadata?.kind === "model"),
  ).length;
  const stats = input.schedulerStats;
  const elapsed =
    input.scanStartedAt > 0
      ? Math.max(0, (input.now ?? performance.now()) - input.scanStartedAt)
      : 0;
  return {
    discoveredAssets: counts.detected,
    autoVerificationCandidates:
      (stats?.startedCount ?? 0) + counts.pending + counts.verifying,
    completedVerifications,
    pendingVerifications: counts.pending + counts.verifying,
    unavailableAssets: counts.unavailable + counts.awaitingAccess,
    unsafeAssets: counts.unsafe,
    verificationDurationMs: Math.round(elapsed),
    spriteSourceRequests: input.spriteSourceRequests,
    duplicateAcquisitions: input.duplicateAcquisitions,
    settled:
      (stats?.settled ?? true) &&
      counts.verifying === 0 &&
      counts.pending === 0,
  };
}
