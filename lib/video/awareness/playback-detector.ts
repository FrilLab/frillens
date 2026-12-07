import type {
  ClassifiedDimension,
  PlaybackKind,
} from "../../../types/media-evidence";

export interface PlaybackObservationInput {
  url?: string | undefined;
  /** True when the media element uses `HTMLMediaElement.srcObject`. */
  isSrcObject?: boolean | undefined;
  /** True only when `srcObject instanceof MediaStream` was directly verified. */
  isMediaStream?: boolean | undefined;
  /** True when the element has `duration === Infinity` and `readyState > 0`. */
  isLiveDuration?: boolean | undefined;
  /** True when a local same-origin `blob:` fetch succeeded and returned readable bytes. */
  localBlobReadable?: boolean | undefined;
  /**
   * True when a local same-origin `blob:` fetch failed.
   * Note: a failed Blob read is advisory only (it may also reflect revocation or
   * transient errors) and NEVER confirms MSE on its own.
   */
  localBlobFetchFailed?: boolean | undefined;
  /** True when an explicitly authorized cooperative diagnostic reported MSE usage. */
  cooperativeMseConfirmed?: boolean | undefined;
  /** Explicit provenance for cooperative MSE confirmation. */
  cooperativeSource?: string | undefined;
  /** Discovery-level status hint from DOM/observer. */
  mediaStatus?:
    | "protected"
    | "stream_manifest"
    | "stream_or_blob"
    | "unresolved_stream"
    | undefined;
  /** True when observation comes directly from an HTML `<video>`/`<audio>` element. */
  fromMediaElement?: boolean | undefined;
}

/**
 * Classifies playback mechanism independently from transport, streaming protocol,
 * container format, and protection state.
 *
 * Strict anti-false-positive rules:
 * - Unknown/unprobed `blob:` URLs remain `unknown` (never assumed ordinary Blob or MSE).
 * - Failed `blob:` reads yield at most advisory `potential_mse`, NEVER `confirmed_mse`.
 * - Unknown `srcObject` types remain `unknown` unless `isMediaStream` is directly verified.
 * - `MediaStream` never establishes WebRTC transport.
 * - `confirmed_mse` requires verified cooperative diagnostic provenance.
 */
export function detectPlaybackMechanism(
  input: PlaybackObservationInput,
): ClassifiedDimension<PlaybackKind> {
  const url = input.url?.trim() ?? "";
  const isBlobUrl = url.startsWith("blob:");
  const isHttpUrl = /^https?:\/\//i.test(url);

  if (input.isMediaStream) {
    return { kind: "media_stream", confidence: "confirmed" };
  }

  if (input.cooperativeMseConfirmed) {
    return {
      kind: "confirmed_mse",
      confidence: input.cooperativeSource ? "confirmed" : "advisory",
    };
  }

  if (input.isSrcObject) {
    // srcObject may be a MediaStream, MediaSourceHandle, or Blob.
    // Without direct MediaStream verification, keep playback unknown.
    return { kind: "unknown", confidence: "unknown" };
  }

  if (isBlobUrl) {
    if (input.localBlobReadable) {
      return { kind: "ordinary_blob", confidence: "confirmed" };
    }
    if (
      input.localBlobFetchFailed ||
      input.isLiveDuration ||
      input.mediaStatus === "unresolved_stream"
    ) {
      // Failed blob read or live Infinity duration suggests MSE, but cannot confirm it.
      return { kind: "potential_mse", confidence: "advisory" };
    }
    // Unprobed blob: URL is ambiguous between ordinary Blob and MediaSource URL.
    return { kind: "unknown", confidence: "unknown" };
  }

  if (isHttpUrl) {
    if (input.mediaStatus === "stream_manifest") {
      if (input.fromMediaElement) {
        return { kind: "native", confidence: "advisory" };
      }
      return { kind: "potential_mse", confidence: "advisory" };
    }
    if (input.fromMediaElement) {
      return { kind: "native", confidence: "confirmed" };
    }
    return { kind: "native", confidence: "advisory" };
  }

  return { kind: "unknown", confidence: "unknown" };
}
