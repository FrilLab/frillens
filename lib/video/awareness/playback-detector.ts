import type {
  ClassifiedDimension,
  PlaybackKind,
} from "../../../types/media-evidence";

export interface PlaybackObservationInput {
  url?: string | undefined;
  /** True when the media element uses `HTMLMediaElement.srcObject`. */
  isSrcObject?: boolean | undefined;
  /** True when `srcObject` was directly observed as a `MediaStream` instance. */
  isMediaStream?: boolean | undefined;
  /** True when the element has `duration === Infinity` and `readyState > 0`. */
  isLiveDuration?: boolean | undefined;
  /** True when a local same-origin `blob:` fetch succeeded and returned readable bytes. */
  localBlobReadable?: boolean | undefined;
  /** True when a local same-origin `blob:` fetch failed (characteristic of MediaSource object URLs). */
  localBlobFetchFailed?: boolean | undefined;
  /** True when an explicitly authorized cooperative diagnostic confirmed MSE usage. */
  cooperativeMseConfirmed?: boolean | undefined;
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
 * Rules:
 * - Never classify every `blob:` URL as MSE.
 * - Never classify `MediaStream` as WebRTC (transport is separate).
 * - Confirm MSE only when reliable evidence exists (failed local blob read on a
 *   MediaSource object URL, or verified cooperative diagnostic).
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

  if (input.isSrcObject) {
    // srcObject may be a MediaStream, MediaSourceHandle, or Blob depending on browser support.
    // Without direct instance confirmation, treat as advisory media_stream unless MSE is confirmed.
    if (input.cooperativeMseConfirmed) {
      return { kind: "confirmed_mse", confidence: "confirmed" };
    }
    return { kind: "media_stream", confidence: "advisory" };
  }

  if (input.cooperativeMseConfirmed) {
    return { kind: "confirmed_mse", confidence: "confirmed" };
  }

  if (isBlobUrl) {
    if (input.localBlobFetchFailed) {
      return { kind: "confirmed_mse", confidence: "confirmed" };
    }
    if (input.localBlobReadable) {
      return { kind: "ordinary_blob", confidence: "confirmed" };
    }
    if (input.isLiveDuration || input.mediaStatus === "unresolved_stream") {
      return { kind: "potential_mse", confidence: "advisory" };
    }
    // An unprobed blob: URL may be an ordinary Blob or a MediaSource URL.
    return { kind: "ordinary_blob", confidence: "advisory" };
  }

  if (isHttpUrl) {
    if (input.mediaStatus === "stream_manifest") {
      // A manifest resource observed via Resource Timing or DOM is typically
      // consumed by an MSE player (HLS.js/DASH.js/Shaka) or native HLS (Safari),
      // so without element-level confirmation, playback mechanism is unknown/advisory.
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
