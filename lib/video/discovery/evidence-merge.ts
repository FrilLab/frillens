import type {
  ClassifiedDimension,
  EvidenceConfidence,
  EvidenceProvenance,
  MediaAccessState,
  MediaEvidence,
  MediaObservationIdentity,
  PlaybackKind,
  TransportKind,
} from "../../../types/media-evidence";
import type { VideoValidationStatus } from "../../../types/video";
import { isEvidenceProtected } from "../awareness/media-state";

const CONFIDENCE_RANK: Record<EvidenceConfidence, number> = {
  unknown: 0,
  advisory: 1,
  confirmed: 2,
};

const VALIDATION_RANK: Record<VideoValidationStatus, number> = {
  unknown: 0,
  inspecting: 1,
  partially_validated: 2,
  validated: 3,
  unsupported: 4,
  invalid: 5,
  failed: 5,
  blocked: 6,
};

const ACCESS_RANK: Record<MediaAccessState, number> = {
  observed: 0,
  unresolved: 1,
  partially_inspected: 2,
  validated: 3,
  unsupported: 4,
  access_denied: 5,
  protected: 6,
};

const MAX_PROVENANCE_ENTRIES = 8;

export interface MergeEvidenceResult {
  merged: MediaEvidence;
  accepted: boolean;
  rejectionReason?:
    | "identity_mismatch"
    | "stale_generation"
    | "stale_timestamp"
    | undefined;
}

/**
 * Verifies whether two observation identities refer to the same scoped media
 * entry in the same tab, frame, document, origin, and generation.
 *
 * A frame identity can never merge into a different frame or origin.
 */
export function isCompatibleObservationIdentity(
  existing: MediaObservationIdentity,
  incoming: MediaObservationIdentity,
):
  | { ok: true }
  | { ok: false; reason: "identity_mismatch" | "stale_generation" } {
  if (
    existing.tabId !== incoming.tabId ||
    existing.frameId !== incoming.frameId ||
    existing.sourceKey !== incoming.sourceKey
  ) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (
    existing.windowId !== undefined &&
    incoming.windowId !== undefined &&
    existing.windowId !== incoming.windowId
  ) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (
    existing.origin !== undefined &&
    incoming.origin !== undefined &&
    existing.origin !== incoming.origin
  ) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (
    existing.documentId !== undefined &&
    incoming.documentId !== undefined &&
    existing.documentId !== incoming.documentId
  ) {
    return { ok: false, reason: "stale_generation" };
  }
  if (
    existing.generation !== undefined &&
    incoming.generation !== undefined &&
    existing.generation !== incoming.generation
  ) {
    return { ok: false, reason: "stale_generation" };
  }
  return { ok: true };
}

function mergeDimension<T extends string>(
  existing: ClassifiedDimension<T>,
  incoming: ClassifiedDimension<T>,
): ClassifiedDimension<T> {
  if (incoming.kind === "unknown") return existing;
  if (existing.kind === "unknown") return incoming;

  const existingRank = CONFIDENCE_RANK[existing.confidence];
  const incomingRank = CONFIDENCE_RANK[incoming.confidence];

  if (incomingRank > existingRank) {
    return incoming;
  }
  if (incomingRank < existingRank) {
    return existing;
  }
  // Same confidence level: keep existing deterministically to avoid oscillation.
  return existing;
}

function mergePlayback(
  existing: ClassifiedDimension<PlaybackKind>,
  incoming: ClassifiedDimension<PlaybackKind>,
): ClassifiedDimension<PlaybackKind> {
  // Confirmed MSE or confirmed MediaStream always refines provisional blob/potential_mse.
  if (
    incoming.kind === "confirmed_mse" &&
    incoming.confidence === "confirmed"
  ) {
    return incoming;
  }
  if (
    existing.kind === "confirmed_mse" &&
    existing.confidence === "confirmed"
  ) {
    return existing;
  }
  // Never downgrade potential_mse to ordinary_blob via advisory evidence alone.
  if (
    existing.kind === "potential_mse" &&
    incoming.kind === "ordinary_blob" &&
    incoming.confidence !== "confirmed"
  ) {
    return existing;
  }
  return mergeDimension(existing, incoming);
}

function mergeTransport(
  existing: ClassifiedDimension<TransportKind>,
  incoming: ClassifiedDimension<TransportKind>,
): ClassifiedDimension<TransportKind> {
  // Hybrid cooperative evidence refines HTTP-only observation because an HTTP
  // resource does not prove all playback bytes travel over HTTP.
  if (
    incoming.kind === "hybrid" &&
    CONFIDENCE_RANK[incoming.confidence] >= CONFIDENCE_RANK[existing.confidence]
  ) {
    return incoming;
  }
  if (
    existing.kind === "hybrid" &&
    CONFIDENCE_RANK[existing.confidence] >= CONFIDENCE_RANK[incoming.confidence]
  ) {
    return existing;
  }
  return mergeDimension(existing, incoming);
}

function mergeProvenance(
  existing: readonly EvidenceProvenance[],
  incoming: readonly EvidenceProvenance[],
): EvidenceProvenance[] {
  const set = new Set<EvidenceProvenance>(existing);
  for (const item of incoming) {
    if (set.size >= MAX_PROVENANCE_ENTRIES) break;
    set.add(item);
  }
  return [...set];
}

/**
 * Deterministically merges an incoming `MediaEvidence` observation into an
 * existing record for the same scoped identity.
 *
 * Security & correctness invariants:
 * - Rejects mismatched tab/frame/origin/document/generation updates.
 * - Rejects stale timestamps (`incoming.updatedAt < existing.observedAt`).
 * - Preserves protection and access-denial precedence (monotonic).
 * - Allows stronger evidence to refine weaker evidence without allowing
 *   advisory metadata to override confirmed or protected states.
 * - Deduplicates provenance cleanly within bounds.
 */
export function mergeMediaEvidence(
  existing: MediaEvidence,
  incoming: MediaEvidence,
): MergeEvidenceResult {
  const compat = isCompatibleObservationIdentity(
    existing.identity,
    incoming.identity,
  );
  if (!compat.ok) {
    return {
      merged: existing,
      accepted: false,
      rejectionReason: compat.reason,
    };
  }

  if (incoming.updatedAt < existing.observedAt) {
    return {
      merged: existing,
      accepted: false,
      rejectionReason: "stale_timestamp",
    };
  }

  const existingProtected = isEvidenceProtected(existing.protection.status);
  const incomingProtected = isEvidenceProtected(incoming.protection.status);

  const protection = existingProtected
    ? existing.protection
    : incomingProtected
      ? incoming.protection
      : CONFIDENCE_RANK[incoming.protection.confidence] >
          CONFIDENCE_RANK[existing.protection.confidence]
        ? incoming.protection
        : existing.protection;

  const isNowProtected = isEvidenceProtected(protection.status);

  const validation: VideoValidationStatus = isNowProtected
    ? "blocked"
    : VALIDATION_RANK[incoming.validation] >
        VALIDATION_RANK[existing.validation]
      ? incoming.validation
      : existing.validation;

  const access: MediaAccessState = isNowProtected
    ? "protected"
    : ACCESS_RANK[incoming.access] > ACCESS_RANK[existing.access]
      ? incoming.access
      : existing.access;

  const playback = mergePlayback(existing.playback, incoming.playback);
  const transport = mergeTransport(existing.transport, incoming.transport);
  const protocol = mergeDimension(existing.protocol, incoming.protocol);
  const container = mergeDimension(existing.container, incoming.container);

  const isManifest = protocol.kind === "hls" || protocol.kind === "dash";
  const nextObservedBytes = isManifest
    ? undefined
    : (incoming.metadata.observedBytes ?? existing.metadata.observedBytes);

  const merged: MediaEvidence = {
    identity: {
      ...existing.identity,
      ...(existing.identity.windowId === undefined &&
      incoming.identity.windowId !== undefined
        ? { windowId: incoming.identity.windowId }
        : {}),
      ...(existing.identity.documentId === undefined &&
      incoming.identity.documentId !== undefined
        ? { documentId: incoming.identity.documentId }
        : {}),
      ...(existing.identity.origin === undefined &&
      incoming.identity.origin !== undefined
        ? { origin: incoming.identity.origin }
        : {}),
      ...(existing.identity.generation === undefined &&
      incoming.identity.generation !== undefined
        ? { generation: incoming.identity.generation }
        : {}),
      ...(existing.identity.elementId === undefined &&
      incoming.identity.elementId !== undefined
        ? { elementId: incoming.identity.elementId }
        : {}),
    },
    provenance: mergeProvenance(existing.provenance, incoming.provenance),
    playback,
    transport,
    protocol,
    container,
    protection,
    access,
    validation,
    metadata: {
      ...existing.metadata,
      ...(incoming.metadata.duration !== undefined
        ? { duration: incoming.metadata.duration }
        : {}),
      ...(incoming.metadata.width !== undefined &&
      incoming.metadata.height !== undefined
        ? {
            width: incoming.metadata.width,
            height: incoming.metadata.height,
          }
        : {}),
      ...(nextObservedBytes !== undefined
        ? { observedBytes: nextObservedBytes }
        : {}),
      ...(incoming.metadata.mimeType !== undefined &&
      (!existing.metadata.mimeType ||
        CONFIDENCE_RANK[container.confidence] >=
          CONFIDENCE_RANK[existing.container.confidence])
        ? { mimeType: incoming.metadata.mimeType }
        : {}),
      ...(incoming.metadata.isLive !== undefined
        ? { isLive: incoming.metadata.isLive }
        : {}),
      ...(incoming.metadata.httpStatus !== undefined
        ? { httpStatus: incoming.metadata.httpStatus }
        : {}),
    },
    observedAt: Math.min(existing.observedAt, incoming.observedAt),
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
  };

  return { merged, accepted: true };
}
