import { describe, expect, it } from "vitest";
import {
  deriveMediaAccessState,
  deriveUserFacingDiagnosticState,
} from "../lib/video/awareness/media-state";
import { detectPlaybackMechanism } from "../lib/video/awareness/playback-detector";
import { detectTransportEvidence } from "../lib/video/awareness/transport-evidence";
import { mergeMediaEvidence } from "../lib/video/discovery/evidence-merge";
import { buildMediaEvidence } from "../lib/video/discovery/media-evidence";
import { groupObservedMedia } from "../lib/video/discovery/media-grouping";
import { classifyMediaSourceEvidence } from "../lib/video/discovery/source-resolution";

describe("Media Transport & Playback Awareness (strict anti-false-positive rules)", () => {
  it("keeps unknown blob URLs ambiguous and never confirms MSE from a failed blob read alone", () => {
    // Unprobed blob URL must remain unknown (ambiguous between ordinary Blob and MSE)
    expect(
      detectPlaybackMechanism({
        url: "blob:https://example.test/1111",
        fromMediaElement: true,
      }),
    ).toEqual({ kind: "unknown", confidence: "unknown" });

    // Verified readable local blob confirms ordinary_blob
    expect(
      detectPlaybackMechanism({
        url: "blob:https://example.test/1111",
        localBlobReadable: true,
      }),
    ).toEqual({ kind: "ordinary_blob", confidence: "confirmed" });

    // Failed blob read is advisory potential_mse, NEVER confirmed_mse
    expect(
      detectPlaybackMechanism({
        url: "blob:https://example.test/2222",
        localBlobFetchFailed: true,
      }),
    ).toEqual({ kind: "potential_mse", confidence: "advisory" });

    // Only explicit cooperative provenance confirms MSE
    expect(
      detectPlaybackMechanism({
        url: "blob:https://example.test/2222",
        cooperativeMseConfirmed: true,
        cooperativeSource: "cooperative_test_player",
      }),
    ).toEqual({ kind: "confirmed_mse", confidence: "confirmed" });
  });

  it("keeps unknown srcObject types unknown and never infers WebRTC from MediaStream", () => {
    // Unknown srcObject (could be MediaStream, MediaSourceHandle, or Blob)
    expect(
      detectPlaybackMechanism({
        isSrcObject: true,
        fromMediaElement: true,
      }),
    ).toEqual({ kind: "unknown", confidence: "unknown" });

    // Directly verified MediaStream instance
    expect(
      detectPlaybackMechanism({
        isSrcObject: true,
        isMediaStream: true,
        fromMediaElement: true,
      }),
    ).toEqual({ kind: "media_stream", confidence: "confirmed" });

    // MediaStream never establishes WebRTC transport
    expect(detectTransportEvidence({})).toEqual({
      kind: "unknown",
      confidence: "unknown",
    });
  });

  it("keeps HTTP resource reads advisory and requires explicit provenance for cooperative transport", () => {
    // Even a confirmed HTTP fetch proves an HTTP resource exists, NOT exclusive HTTP playback
    expect(
      detectTransportEvidence({
        url: "https://media.example.test/stream/index.m3u8",
        httpResponseObserved: true,
        httpFetchConfirmed: true,
      }),
    ).toEqual({ kind: "http", confidence: "advisory" });

    // Cooperative stats without provenance source are ignored
    expect(
      detectTransportEvidence({
        url: "https://media.example.test/stream/index.m3u8",
        cooperativeStats: {
          source: "",
          httpBytes: 4096,
          peerBytes: 8192,
          verified: true,
        },
      }),
    ).toEqual({ kind: "http", confidence: "advisory" });

    // Cooperative stats with explicit verified provenance
    expect(
      detectTransportEvidence({
        url: "https://media.example.test/stream/index.m3u8",
        httpResponseObserved: true,
        cooperativeStats: {
          source: "cooperative_test_player",
          httpBytes: 4096,
          peerBytes: 8192,
          verified: true,
        },
      }),
    ).toEqual({ kind: "hybrid", confidence: "confirmed" });

    expect(
      detectTransportEvidence({
        cooperativeStats: {
          source: "cooperative_test_player",
          httpBytes: 0,
          peerBytes: 16384,
          verified: true,
        },
      }),
    ).toEqual({ kind: "webrtc", confidence: "confirmed" });
  });

  it("does not treat absence of EME signals as proof that media is unprotected", () => {
    const ev = buildMediaEvidence({
      identity: {
        tabId: 1,
        frameId: 0,
        origin: "https://example.test",
        sourceKey: "https://example.test/video.mp4",
      },
      source: {
        url: "https://example.test/video.mp4",
        contentType: "video/mp4",
      },
      fromMediaElement: true,
      httpResponseObserved: true,
      now: 1000,
    });

    expect(ev.protection.status).toBe("unknown");
    expect(ev.protection.confidence).toBe("unknown");
    expect(ev.transport).toEqual({ kind: "http", confidence: "advisory" });
    expect(ev.playback).toEqual({ kind: "native", confidence: "confirmed" });
    expect(deriveUserFacingDiagnosticState(ev)).toBe("source_available");
  });

  it("maps access denial, protection, manifest, and unresolved states honestly", () => {
    expect(
      deriveMediaAccessState({
        protectionStatus: "none",
        validationStatus: "unknown",
        httpStatus: 403,
      }),
    ).toBe("access_denied");

    const unresolvedBlob = buildMediaEvidence({
      identity: {
        tabId: 1,
        frameId: 0,
        sourceKey: "blob:https://example.test/mse-1",
      },
      source: {
        url: "blob:https://example.test/mse-1",
        mediaStatus: "unresolved_stream",
      },
      localBlobFetchFailed: true,
      now: 1000,
    });
    expect(unresolvedBlob.playback).toEqual({
      kind: "potential_mse",
      confidence: "advisory",
    });
    expect(unresolvedBlob.access).toBe("unresolved");
    expect(deriveUserFacingDiagnosticState(unresolvedBlob)).toBe(
      "streaming_unresolved",
    );
  });
});

describe("Unified MediaEvidence merging & correctness hardening (P0-4)", () => {
  it("uses last accepted update for temporal precedence and keeps late protection monotonic without overwriting current metadata", () => {
    const identity = {
      tabId: 1,
      frameId: 0,
      origin: "https://example.test",
      sourceKey: "https://example.test/stream.m3u8",
    };

    // Initial observation at 1000
    const initial = buildMediaEvidence({
      identity,
      source: {
        url: "https://example.test/stream.m3u8",
        contentType: "application/vnd.apple.mpegurl",
      },
      duration: 10,
      dimensions: { width: 640, height: 360 },
      now: 1000,
    });

    // Accepted update at 3000
    const updated = buildMediaEvidence({
      identity,
      source: {
        url: "https://example.test/stream.m3u8",
        contentType: "application/vnd.apple.mpegurl",
      },
      duration: 25,
      dimensions: { width: 1280, height: 720 },
      now: 3000,
    });
    const at3000 = mergeMediaEvidence(initial, updated);
    expect(at3000.accepted).toBe(true);
    expect(at3000.merged.metadata.duration).toBe(25);
    expect(at3000.merged.metadata.width).toBe(1280);

    // Delayed ordinary observation at 2000 must be rejected; current metadata stays intact
    const delayedOrdinary = buildMediaEvidence({
      identity,
      source: {
        url: "https://example.test/stream.m3u8",
        contentType: "application/vnd.apple.mpegurl",
      },
      duration: 12,
      dimensions: { width: 320, height: 180 },
      now: 2000,
    });
    const afterDelayed = mergeMediaEvidence(at3000.merged, delayedOrdinary);
    expect(afterDelayed.accepted).toBe(false);
    expect(afterDelayed.rejectionReason).toBe("stale_timestamp");
    expect(afterDelayed.merged.metadata.duration).toBe(25);
    expect(afterDelayed.merged.metadata.width).toBe(1280);

    // Late protection signal at 2000 still blocks the source WITHOUT overwriting current metadata
    const lateProtected = buildMediaEvidence({
      identity,
      source: {
        url: "https://example.test/stream.m3u8",
        hasMediaKeys: true,
      },
      duration: 5,
      dimensions: { width: 160, height: 90 },
      now: 2000,
    });
    const afterLateProtect = mergeMediaEvidence(at3000.merged, lateProtected);
    expect(afterLateProtect.accepted).toBe(true);
    expect(afterLateProtect.merged.protection.status).toBe("eme_protected");
    expect(afterLateProtect.merged.access).toBe("protected");
    expect(afterLateProtect.merged.validation).toBe("blocked");
    // Current metadata from t=3000 must remain untouched
    expect(afterLateProtect.merged.metadata.duration).toBe(25);
    expect(afterLateProtect.merged.metadata.width).toBe(1280);
    expect(afterLateProtect.merged.updatedAt).toBe(3000);
  });

  it("rejects merges with missing identity fields or conflicting elementIds", () => {
    const scoped = buildMediaEvidence({
      identity: {
        tabId: 5,
        windowId: 1,
        frameId: 0,
        documentId: "doc-1",
        origin: "https://example.test",
        generation: "a".repeat(32),
        sourceKey: "https://example.test/clip.mp4",
        elementId: "srcobj-1",
      },
      source: { url: "https://example.test/clip.mp4" },
      now: 1000,
    });

    // Missing documentId / generation must not merge into scoped record
    const unscoped = buildMediaEvidence({
      identity: {
        tabId: 5,
        windowId: 1,
        frameId: 0,
        origin: "https://example.test",
        sourceKey: "https://example.test/clip.mp4",
        elementId: "srcobj-1",
      },
      source: { url: "https://example.test/clip.mp4" },
      now: 2000,
    });
    expect(mergeMediaEvidence(scoped, unscoped)).toMatchObject({
      accepted: false,
      rejectionReason: "identity_mismatch",
    });

    // Different elementId must not merge
    const otherElement = buildMediaEvidence({
      identity: { ...scoped.identity, elementId: "srcobj-2" },
      source: { url: "https://example.test/clip.mp4" },
      now: 2000,
    });
    expect(mergeMediaEvidence(scoped, otherElement)).toMatchObject({
      accepted: false,
      rejectionReason: "identity_mismatch",
    });
  });

  it("drops observedBytes when a resource resolves to a manifest and returns immutable snapshots", () => {
    const base = buildMediaEvidence({
      identity: {
        tabId: 3,
        frameId: 0,
        origin: "https://example.test",
        sourceKey: "https://example.test/stream",
      },
      source: { url: "https://example.test/stream" },
      observedBytes: 4096,
      now: 1000,
    });
    expect(base.metadata.observedBytes).toBe(4096);

    const manifest = buildMediaEvidence({
      identity: base.identity,
      source: {
        url: "https://example.test/stream",
        bodyPrefix: "#EXTM3U\n#EXT-X-VERSION:3\n",
      },
      now: 2000,
    });
    const merged = mergeMediaEvidence(base, manifest);
    expect(merged.accepted).toBe(true);
    expect(merged.merged.protocol).toEqual({
      kind: "hls",
      confidence: "confirmed",
    });
    // Manifest byte length must be stripped from metadata.observedBytes
    expect(merged.merged.metadata.observedBytes).toBeUndefined();
    expect(Object.isFrozen(merged.merged)).toBe(true);
    expect(Object.isFrozen(merged.merged.provenance)).toBe(true);
    expect(Object.isFrozen(merged.merged.metadata)).toBe(true);
  });

  it("demotes conflicting advisory container/MIME claims to unknown until confirmed", () => {
    const asMp4 = buildMediaEvidence({
      identity: {
        tabId: 4,
        frameId: 0,
        origin: "https://example.test",
        sourceKey: "https://example.test/media",
      },
      source: {
        url: "https://example.test/media",
        contentType: "video/mp4",
      },
      now: 1000,
    });
    const asWebm = buildMediaEvidence({
      identity: asMp4.identity,
      source: {
        url: "https://example.test/media",
        contentType: "video/webm",
      },
      now: 2000,
    });

    const conflicted = mergeMediaEvidence(asMp4, asWebm);
    expect(conflicted.accepted).toBe(true);
    expect(conflicted.merged.container).toEqual({
      kind: "unknown",
      confidence: "unknown",
    });
    expect(conflicted.merged.metadata.mimeType).toBeUndefined();
  });

  it("flags contradictory MIME vs extension in source resolution without promoting to mime_and_extension", () => {
    const webmOnMp4 = classifyMediaSourceEvidence({
      url: "https://media.example.test/video.mp4",
      contentType: "video/webm",
    });
    expect(webmOnMp4.contradictoryMetadata).toBe(true);
    expect(webmOnMp4.evidenceStrength).toBe("mime_only");
    expect(webmOnMp4.validated).toBe(false);

    const hlsMimeOnMpd = classifyMediaSourceEvidence({
      url: "https://media.example.test/stream.mpd",
      contentType: "application/vnd.apple.mpegurl",
    });
    expect(hlsMimeOnMpd.contradictoryMetadata).toBe(true);
    expect(hlsMimeOnMpd.evidenceStrength).toBe("mime_only");
    expect(hlsMimeOnMpd.validated).toBe(false);
  });

  it("attaches unified evidence on grouped VideoAssets and keeps separate frames isolated", () => {
    const assets = groupObservedMedia([
      {
        url: "https://cdn.example.test/a/master.m3u8",
        tabId: 10,
        frameId: 0,
        origin: "https://app.example.test",
        contentType: "application/vnd.apple.mpegurl",
      },
      {
        url: "https://cdn.example.test/a/master.m3u8",
        tabId: 10,
        frameId: 4,
        origin: "https://embed.example.test",
        contentType: "application/vnd.apple.mpegurl",
      },
      {
        url: "https://cdn.example.test/a/master.m3u8",
        tabId: 10,
        frameId: 0,
        origin: "https://app.example.test",
        cooperativeStats: {
          source: "cooperative_test_player",
          httpBytes: 2048,
          peerBytes: 4096,
          verified: true,
        },
      },
    ]);

    expect(assets).toHaveLength(2);
    const topAsset = assets.find((a) => a.frameId === 0);
    const frameAsset = assets.find((a) => a.frameId === 4);
    expect(topAsset?.evidence?.transport).toEqual({
      kind: "hybrid",
      confidence: "confirmed",
    });
    expect(frameAsset?.evidence?.transport).toEqual({
      kind: "http",
      confidence: "advisory",
    });
    expect(frameAsset?.evidence?.identity.frameId).toBe(4);
    expect(frameAsset?.evidence?.provenance).toContain("frame");
  });
});
