import type {
  ClassifiedDimension,
  CooperativeTransportStats,
  TransportKind,
} from "../../../types/media-evidence";

export interface TransportObservationInput {
  url?: string | undefined;
  /** True when an HTTP(S) response (prefix, manifest, or resource timing) was actually observed. */
  httpResponseObserved?: boolean | undefined;
  /** True when an HTTP(S) read or manifest fetch succeeded from the extension/page. */
  httpFetchConfirmed?: boolean | undefined;
  /**
   * Optional cooperative transport statistics from an owned test player or
   * explicitly authorized diagnostic interface. Never populated via RTCPeerConnection
   * hooking, DataChannel interception, ICE candidates, or SDP inspection.
   */
  cooperativeStats?: CooperativeTransportStats | undefined;
}

function isValidByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function hasValidCooperativeProvenance(
  stats: CooperativeTransportStats,
): boolean {
  return (
    typeof stats.source === "string" &&
    stats.source.trim().length > 0 &&
    stats.source.length <= 64
  );
}

/**
 * Classifies transport independently from playback mechanism, protocol, and container.
 *
 * Strict anti-false-positive rules:
 * - An observed HTTP media response or HTTP fetch proves an HTTP resource exists,
 *   NOT that all playback bytes use HTTP exclusively -> always `advisory`.
 * - A MediaStream or srcObject without cooperative WebRTC stats remains `unknown`.
 * - Cooperative transport counters require explicit `source` provenance; only
 *   explicitly verified cooperative counters can yield `confirmed` transport.
 * - Quick Profile cannot enumerate arbitrary page-owned WebRTC connections.
 */
export function detectTransportEvidence(
  input: TransportObservationInput,
): ClassifiedDimension<TransportKind> {
  const stats = input.cooperativeStats;
  if (
    stats &&
    hasValidCooperativeProvenance(stats) &&
    isValidByteCount(stats.httpBytes) &&
    isValidByteCount(stats.peerBytes)
  ) {
    const confidence = stats.verified === true ? "confirmed" : "advisory";
    if (stats.httpBytes > 0 && stats.peerBytes > 0) {
      return { kind: "hybrid", confidence };
    }
    if (stats.peerBytes > 0 && stats.httpBytes === 0) {
      return { kind: "webrtc", confidence };
    }
    if (stats.httpBytes > 0 && stats.peerBytes === 0) {
      return { kind: "http", confidence };
    }
  }

  const url = input.url?.trim() ?? "";
  const isHttpUrl = /^https?:\/\//i.test(url);

  if (input.httpFetchConfirmed || input.httpResponseObserved || isHttpUrl) {
    // An HTTP resource read or URL proves an HTTP resource exists,
    // never exclusive HTTP playback for the whole player session.
    return { kind: "http", confidence: "advisory" };
  }

  return { kind: "unknown", confidence: "unknown" };
}
