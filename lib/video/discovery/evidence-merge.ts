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

function freezeEvidence(evidence: MediaEvidence): MediaEvidence {
  return Object.freeze({
    ...evidence,
    identity: Object.freeze({ ...evidence.identity }),
    provenance: Object.freeze([...evidence.provenance]) as EvidenceProvenance[],
    playback: Object.freeze({ ...evidence.playback }),
    transport: Object.freeze({ ...evidence.transport }),
    protocol: Object.freeze({ ...evidence.protocol }),
    container: Object.freeze({ ...evidence.container }),
    protection: Object.freeze({ ...evidence.protection }),
    metadata: Object.freeze({ ...evidence.metadata }),
  });
}

/**
 * Verifies whether two observation identities refer to the same scoped media
 * entry in the same tab, window, frame, document, origin, generation, and element.
 *
 * Strict anti-confusion rules:
 * - A frame identity can never merge into a different frame or origin.
 * - A scoped identity (with documentId/generation/origin/windowId) never merges
 *   with an unscoped identity missing that field, preventing unverified records
 *   from polluting verified observations.
 * - Distinct elementIds never merge into a single player record.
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
  if (existing.windowId !== incoming.windowId) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (existing.origin !== incoming.origin) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (existing.elementId !== incoming.elementId) {
    return { ok: false, reason: "identity_mismatch" };
  }
  if (existing.documentId !== incoming.documentId) {
    return {
      ok: false,
      reason:
        existing.documentId !== undefined && incoming.documentId !== undefined
          ? "stale_generation"
          : "identity_mismatch",
    };
  }
  if (existing.generation !== incoming.generation) {
    return {
      ok: false,
      reason:
        existing.generation !== undefined && incoming.generation !== undefined
          ? "stale_generation"
          : "identity_mismatch",
    };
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
  // Equal confidence: if both are advisory and disagree, keep unknown rather
  // than fabricating certainty from contradictory advisory metadata.
  if (existing.kind !== incoming.kind && existing.confidence === "advisory") {
    return { kind: "unknown" as T, confidence: "unknown" };
  }
  return existing;
}

function mergePlayback(
  existing: ClassifiedDimension<PlaybackKind>,
  incoming: ClassifiedDimension<PlaybackKind>,
): ClassifiedDimension<PlaybackKind> {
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
 * - Rejects mismatched tab/window/frame/origin/document/generation/element updates.
 * - Rejects stale timestamps EXCEPT for late-arriving protection or access-denial
 *   evidence, which is NEVER discarded due to an older timestamp.
 * - Preserves protection and access-denial precedence (monotonic).
 * - Demotes contradictory advisory container/protocol claims to `unknown`.
 * - Removes `observedBytes` whenever protocol resolves to a manifest (`hls`/`dash`).
 * - Returns an immutable frozen snapshot.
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
      merged: freezeEvidence(existing),
      accepted: false,
      rejectionReason: compat.reason,
    };
  }

  const existingProtected = isEvidenceProtected(existing.protection.status);
  const incomingProtected = isEvidenceProtected(incoming.protection.status);
  const incomingSecuritySignal =
    incomingProtected || incoming.access === "access_denied";

  // Compare incoming timestamp against the last accepted update (existing.updatedAt).
  const isStaleTimestamp = incoming.updatedAt < existing.updatedAt;

  // Reject delayed ordinary updates so stale metadata never overwrites current values.
  if (isStaleTimestamp && !incomingSecuritySignal) {
    return {
      merged: freezeEvidence(existing),
      accepted: false,
      rejectionReason: "stale_timestamp",
    };
  }

  // Late protection or access-denial evidence is processed monotonically WITHOUT
  // allowing unrelated stale ordinary metadata to overwrite current values.
  if (isStaleTimestamp && incomingSecuritySignal) {
    const protection = existingProtected
      ? existing.protection
      : incomingProtected
        ? incoming.protection
        : existing.protection;
    const isNowProtected = isEvidenceProtected(protection.status);
    const access: MediaAccessState = isNowProtected
      ? "protected"
      : ACCESS_RANK[incoming.access] > ACCESS_RANK[existing.access]
        ? incoming.access
        : existing.access;
    const validation: VideoValidationStatus = isNowProtected
      ? "blocked"
      : existing.validation;

    return {
      merged: freezeEvidence({
        ...existing,
        provenance: mergeProvenance(existing.provenance, incoming.provenance),
        protection,
        access,
        validation,
        observedAt: Math.min(existing.observedAt, incoming.observedAt),
        updatedAt: existing.updatedAt,
      }),
      accepted: true,
    };
  }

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

  const {
    observedBytes: _droppedBytes,
    mimeType: existingMime,
    ...restExistingMeta
  } = existing.metadata;

  let nextMimeType = existingMime;
  if (incoming.metadata.mimeType !== undefined) {
    if (
      container.kind === "unknown" &&
      existingMime &&
      existingMime !== incoming.metadata.mimeType
    ) {
      // Conflicting advisory MIME types: clear ambiguous MIME until confirmed.
      nextMimeType = undefined;
    } else if (
      !existingMime ||
      CONFIDENCE_RANK[container.confidence] >
        CONFIDENCE_RANK[existing.container.confidence]
    ) {
      nextMimeType = incoming.metadata.mimeType;
    }
  }

  const merged = freezeEvidence({
    identity: { ...existing.identity },
    provenance: mergeProvenance(existing.provenance, incoming.provenance),
    playback,
    transport,
    protocol,
    container,
    protection,
    access,
    validation,
    metadata: {
      ...restExistingMeta,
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
      ...(nextMimeType !== undefined ? { mimeType: nextMimeType } : {}),
      ...(incoming.metadata.isLive !== undefined
        ? { isLive: incoming.metadata.isLive }
        : {}),
      ...(incoming.metadata.httpStatus !== undefined
        ? { httpStatus: incoming.metadata.httpStatus }
        : {}),
    },
    observedAt: Math.min(existing.observedAt, incoming.observedAt),
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
  });

  return { merged, accepted: true };
}
