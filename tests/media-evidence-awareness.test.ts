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

describe("Media Transport & Playback Awareness (orthogonal dimensions)", () => {
  it("does not classify every blob URL as MSE", () => {
    const unprobedBlob = detectPlaybackMechanism({
      url: "blob:https://example.test/1111",
      fromMediaElement: true,
    });
    expect(unprobedBlob).toEqual({
      kind: "ordinary_blob",
      confidence: "advisory",
    });

    const readableBlob = detectPlaybackMechanism({
      url: "blob:https://example.test/1111",
      localBlobReadable: true,
    });
    expect(readableBlob).toEqual({
      kind: "ordinary_blob",
      confidence: "confirmed",
    });

    const liveBlob = detectPlaybackMechanism({
      url: "blob:https://example.test/2222",
      isLiveDuration: true,
    });
    expect(liveBlob).toEqual({
      kind: "potential_mse",
      confidence: "advisory",
    });

    const failedBlob = detectPlaybackMechanism({
      url: "blob:https://example.test/2222",
      localBlobFetchFailed: true,
    });
    expect(failedBlob).toEqual({
      kind: "confirmed_mse",
      confidence: "confirmed",
    });
  });

  it("does not classify MediaStream as WebRTC without cooperative transport evidence", () => {
    const playback = detectPlaybackMechanism({
      isSrcObject: true,
      isMediaStream: true,
      fromMediaElement: true,
    });
    expect(playback).toEqual({
      kind: "media_stream",
      confidence: "confirmed",
    });

    const transport = detectTransportEvidence({});
    expect(transport).toEqual({
      kind: "unknown",
      confidence: "unknown",
    });
  });

  it("classifies HTTP, WebRTC, and Hybrid transport from cooperative stats without hooking RTCPeerConnection", () => {
    expect(
      detectTransportEvidence({
        url: "https://media.example.test/stream/index.m3u8",
        httpResponseObserved: true,
      }),
    ).toEqual({ kind: "http", confidence: "advisory" });

    expect(
      detectTransportEvidence({
        url: "https://media.example.test/stream/index.m3u8",
        httpResponseObserved: true,
        cooperativeStats: { httpBytes: 4096, peerBytes: 8192, verified: true },
      }),
    ).toEqual({ kind: "hybrid", confidence: "confirmed" });

    expect(
      detectTransportEvidence({
        cooperativeStats: { httpBytes: 0, peerBytes: 16384, verified: true },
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
    expect(ev.protocol).toEqual({
      kind: "progressive",
      confidence: "advisory",
    });
    expect(ev.container).toEqual({ kind: "mp4", confidence: "advisory" });
    expect(ev.playback).toEqual({ kind: "native", confidence: "confirmed" });
    expect(ev.transport).toEqual({ kind: "http", confidence: "advisory" });
    expect(ev.access).toBe("observed");
    expect(ev.validation).toBe("unknown");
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

    expect(
      deriveMediaAccessState({
        protectionStatus: "eme_protected",
        validationStatus: "validated",
        httpStatus: 200,
      }),
    ).toBe("protected");

    const unresolvedMse = buildMediaEvidence({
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
    expect(unresolvedMse.playback).toEqual({
      kind: "confirmed_mse",
      confidence: "confirmed",
    });
    expect(unresolvedMse.access).toBe("unresolved");
    expect(deriveUserFacingDiagnosticState(unresolvedMse)).toBe(
      "streaming_unresolved",
    );
  });
});

describe("Unified MediaEvidence merging & security invariants", () => {
  it("refines weaker advisory evidence with stronger confirmed evidence while preserving provenance", () => {
    const base = buildMediaEvidence({
      identity: {
        tabId: 7,
        windowId: 2,
        frameId: 0,
        documentId: "doc-a",
        origin: "https://media.example.test",
        generation: "a".repeat(32),
        sourceKey: "https://media.example.test/play",
      },
      source: {
        url: "https://media.example.test/play",
      },
      fromMediaElement: true,
      now: 1000,
    });
    expect(base.protocol.kind).toBe("unknown");
    expect(base.provenance).toContain("element");

    const prefixHeader = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
      0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    const refined = buildMediaEvidence({
      identity: base.identity,
      source: {
        url: "https://media.example.test/play",
        contentType: "video/mp4",
        headerBytes: prefixHeader,
      },
      httpFetchConfirmed: true,
      duration: 12.5,
      dimensions: { width: 1280, height: 720 },
      now: 2000,
    });

    const result = mergeMediaEvidence(base, refined);
    expect(result.accepted).toBe(true);
    expect(result.merged.protocol).toEqual({
      kind: "progressive",
      confidence: "confirmed",
    });
    expect(result.merged.container).toEqual({
      kind: "mp4",
      confidence: "confirmed",
    });
    expect(result.merged.transport).toEqual({
      kind: "http",
      confidence: "confirmed",
    });
    // Prefix inspection must never mark complete validation!
    expect(result.merged.validation).toBe("partially_validated");
    expect(result.merged.access).toBe("partially_inspected");
    expect(result.merged.provenance).toEqual(
      expect.arrayContaining([
        "element",
        "document",
        "resource",
        "header_prefix",
      ]),
    );
    expect(result.merged.metadata.duration).toBe(12.5);
    expect(result.merged.metadata.width).toBe(1280);
  });

  it("preserves protection precedence even when later advisory metadata arrives", () => {
    const initial = buildMediaEvidence({
      identity: {
        tabId: 1,
        frameId: 0,
        origin: "https://example.test",
        sourceKey: "https://example.test/stream.m3u8",
      },
      source: {
        url: "https://example.test/stream.m3u8",
        contentType: "application/vnd.apple.mpegurl",
      },
      now: 1000,
    });

    const lateProtected = buildMediaEvidence({
      identity: initial.identity,
      source: {
        url: "https://example.test/stream.m3u8",
        hlsEncryptionMethod: "AES-128",
      },
      now: 2000,
    });

    const afterProtect = mergeMediaEvidence(initial, lateProtected);
    expect(afterProtect.accepted).toBe(true);
    expect(afterProtect.merged.protection.status).toBe("encrypted_hls");
    expect(afterProtect.merged.access).toBe("protected");
    expect(afterProtect.merged.validation).toBe("blocked");

    // Later advisory observation cannot clear protection
    const advisoryUpdate = buildMediaEvidence({
      identity: initial.identity,
      source: {
        url: "https://example.test/stream.m3u8",
        contentType: "application/vnd.apple.mpegurl",
      },
      httpFetchConfirmed: true,
      now: 3000,
    });
    const afterAdvisory = mergeMediaEvidence(
      afterProtect.merged,
      advisoryUpdate,
    );
    expect(afterAdvisory.accepted).toBe(true);
    expect(afterAdvisory.merged.protection.status).toBe("encrypted_hls");
    expect(afterAdvisory.merged.access).toBe("protected");
    expect(afterAdvisory.merged.validation).toBe("blocked");
  });

  it("rejects mismatched frame identities, cross-origin merges, and stale observer generations", () => {
    const base = buildMediaEvidence({
      identity: {
        tabId: 5,
        windowId: 1,
        frameId: 3,
        documentId: "doc-frame-3",
        origin: "https://frame.example.test",
        generation: "1".repeat(32),
        sourceKey: "https://frame.example.test/clip.mp4",
      },
      source: { url: "https://frame.example.test/clip.mp4" },
      now: 2000,
    });

    // Different frameId
    const otherFrame = buildMediaEvidence({
      identity: { ...base.identity, frameId: 0 },
      source: { url: "https://frame.example.test/clip.mp4" },
      now: 3000,
    });
    expect(mergeMediaEvidence(base, otherFrame)).toMatchObject({
      accepted: false,
      rejectionReason: "identity_mismatch",
    });

    // Stale generation
    const staleGen = buildMediaEvidence({
      identity: { ...base.identity, generation: "2".repeat(32) },
      source: { url: "https://frame.example.test/clip.mp4" },
      now: 3000,
    });
    expect(mergeMediaEvidence(base, staleGen)).toMatchObject({
      accepted: false,
      rejectionReason: "stale_generation",
    });

    // Stale timestamp
    const staleTs = buildMediaEvidence({
      identity: base.identity,
      source: { url: "https://frame.example.test/clip.mp4" },
      now: 500,
    });
    expect(mergeMediaEvidence(base, staleTs)).toMatchObject({
      accepted: false,
      rejectionReason: "stale_timestamp",
    });
  });

  it("attaches unified evidence on grouped VideoAssets and keeps separate players & frames isolated", () => {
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
        cooperativeStats: { httpBytes: 2048, peerBytes: 4096, verified: true },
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

  it("flags contradictory MIME vs extension evidence without promoting to mime_and_extension", async () => {
    const { classifyMediaSourceEvidence } = await import(
      "../lib/video/discovery/source-resolution"
    );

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
});
