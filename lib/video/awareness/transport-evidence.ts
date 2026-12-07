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

/**
 * Classifies transport independently from playback mechanism, protocol, and container.
 *
 * Rules:
 * - An observed HTTP media response proves an HTTP resource exists, not that all
 *   playback data uses HTTP when cooperative peer stats report peer bytes.
 * - A MediaStream or srcObject without cooperative WebRTC stats remains `unknown`.
 * - Quick Profile cannot enumerate arbitrary page-owned WebRTC connections.
 */
export function detectTransportEvidence(
  input: TransportObservationInput,
): ClassifiedDimension<TransportKind> {
  const stats = input.cooperativeStats;
  if (
    stats &&
    isValidByteCount(stats.httpBytes) &&
    isValidByteCount(stats.peerBytes)
  ) {
    const confidence = stats.verified ? "confirmed" : "advisory";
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

  if (input.httpFetchConfirmed && isHttpUrl) {
    return { kind: "http", confidence: "confirmed" };
  }

  if (input.httpResponseObserved || isHttpUrl) {
    // Observing an HTTP URL or Resource Timing entry is advisory proof of an
    // HTTP resource, not proof that all playback bytes are HTTP-only.
    return { kind: "http", confidence: "advisory" };
  }

  return { kind: "unknown", confidence: "unknown" };
}
