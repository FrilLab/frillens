import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFrameSessionRegistry } from "../lib/runtime/frame-session-registry";
import { inspectVideoAssetManifest } from "../lib/video/adapters/quick-video-manifest";
import { deriveUserFacingDiagnosticState } from "../lib/video/awareness/media-state";
import { mergeMediaEvidence } from "../lib/video/discovery/evidence-merge";
import { buildMediaEvidence } from "../lib/video/discovery/media-evidence";
import { groupObservedMedia } from "../lib/video/discovery/media-grouping";
import {
  classifyMediaSourceEvidence,
  resolveObservedCandidatePrefix,
} from "../lib/video/discovery/source-resolution";
import {
  hasFfmpegToolchain,
  startMediaTestLab,
} from "../scripts/media-test-lab.mjs";

const runLab = hasFfmpegToolchain();

describe.skipIf(!runLab)(
  "Media Test Lab (synthetic FFmpeg fixtures & validation matrix)",
  () => {
    let lab: Awaited<ReturnType<typeof startMediaTestLab>>;

    beforeAll(async () => {
      lab = await startMediaTestLab();
    }, 30_000);

    afterAll(async () => {
      await lab?.close();
    });

    it("validates progressive MP4, WebM, audio-only, video-only, and extensionless media via bounded prefix resolution", async () => {
      const policy = { allowLocalhost: true };

      const opaqueMp4 = await resolveObservedCandidatePrefix(
        `${lab.primaryOrigin}/media/opaque-mp4`,
        { pageUrl: `${lab.primaryOrigin}/lab`, urlPolicy: policy },
      );
      expect(opaqueMp4.resolution.kind).toBe("progressive");
      expect(opaqueMp4.resolution.container).toBe("mp4");
      expect(opaqueMp4.resolution.validated).toBe(true);
      expect(opaqueMp4.totalLength).toBeGreaterThan(0);

      const webm = await resolveObservedCandidatePrefix(
        `${lab.primaryOrigin}/media/progressive.webm`,
        { pageUrl: `${lab.primaryOrigin}/lab`, urlPolicy: policy },
      );
      expect(webm.resolution.kind).toBe("progressive");
      expect(webm.resolution.container).toBe("webm");

      const wav = await resolveObservedCandidatePrefix(
        `${lab.primaryOrigin}/media/audio-only.wav`,
        {
          pageUrl: `${lab.primaryOrigin}/lab`,
          urlPolicy: policy,
          category: "audio",
        },
      );
      expect(wav.resolution.kind).toBe("progressive");
      expect(wav.resolution.container).toBe("wav");
      expect(wav.resolution.category).toBe("audio");

      const videoOnly = await resolveObservedCandidatePrefix(
        `${lab.primaryOrigin}/media/video-only.mp4`,
        { pageUrl: `${lab.primaryOrigin}/lab`, urlPolicy: policy },
      );
      expect(videoOnly.resolution.kind).toBe("progressive");
      expect(videoOnly.resolution.container).toBe("mp4");
    });

    it("validates HLS VOD, Live HLS, extensionless HLS, DASH VOD, and extensionless DASH manifests", async () => {
      const policy = { allowLocalhost: true };
      const assets = groupObservedMedia([
        {
          url: `${lab.primaryOrigin}/hls/opaque-master`,
          tabId: 1,
          frameId: 0,
          origin: lab.primaryOrigin,
          pageUrl: `${lab.primaryOrigin}/lab`,
          contentType: "application/vnd.apple.mpegurl",
        },
        {
          url: `${lab.primaryOrigin}/hls/live.m3u8`,
          tabId: 1,
          frameId: 0,
          origin: lab.primaryOrigin,
          pageUrl: `${lab.primaryOrigin}/lab`,
          contentType: "application/vnd.apple.mpegurl",
        },
        {
          url: `${lab.primaryOrigin}/dash/opaque-manifest`,
          tabId: 1,
          frameId: 0,
          origin: lab.primaryOrigin,
          pageUrl: `${lab.primaryOrigin}/lab`,
          contentType: "application/dash+xml",
        },
      ]);

      expect(assets).toHaveLength(3);
      const ac = new AbortController();

      const hlsMaster = await inspectVideoAssetManifest(assets[0]!, {
        signal: ac.signal,
        urlPolicy: policy,
      });
      expect(hlsMaster.protocol).toBe("hls");
      expect(hlsMaster.variants.length).toBe(2);
      expect(hlsMaster.capabilities.canStreamDownload).toBe(true);
      expect(hlsMaster.isLive).toBe(false);

      const hlsLive = await inspectVideoAssetManifest(assets[1]!, {
        signal: ac.signal,
        urlPolicy: policy,
      });
      expect(hlsLive.protocol).toBe("hls");
      expect(hlsLive.isLive).toBe(true);
      expect(hlsLive.capabilities.canRecordLive).toBe(true);
      expect(hlsLive.capabilities.canStreamDownload).toBe(false);

      const dashVod = await inspectVideoAssetManifest(assets[2]!, {
        signal: ac.signal,
        urlPolicy: policy,
      });
      expect(dashVod.protocol).toBe("dash");
      expect(dashVod.variants.length).toBeGreaterThanOrEqual(1);
      expect(dashVod.audioTracks.length).toBeGreaterThanOrEqual(1);
      expect(dashVod.capabilities.canStreamDownload).toBe(true);
    });

    it("blocks encrypted HLS, protected DASH, XXE manifests, misleading extensions, malformed containers, and HTTP 401/403", async () => {
      const policy = { allowLocalhost: true };
      const ac = new AbortController();

      // Encrypted HLS
      const encAssets = groupObservedMedia([
        {
          url: `${lab.primaryOrigin}/neg/encrypted.m3u8`,
          tabId: 1,
          frameId: 0,
          origin: lab.primaryOrigin,
          pageUrl: `${lab.primaryOrigin}/lab`,
          contentType: "application/vnd.apple.mpegurl",
        },
      ]);
      const encResult = await inspectVideoAssetManifest(encAssets[0]!, {
        signal: ac.signal,
        urlPolicy: policy,
      });
      expect(encResult.protectionStatus).toBe("encrypted_hls");
      expect(encResult.validationStatus).toBe("blocked");
      expect(encResult.capabilities.canStreamDownload).toBe(false);

      // Protected DASH
      const drmAssets = groupObservedMedia([
        {
          url: `${lab.primaryOrigin}/neg/protected.mpd`,
          tabId: 1,
          frameId: 0,
          origin: lab.primaryOrigin,
          pageUrl: `${lab.primaryOrigin}/lab`,
          contentType: "application/dash+xml",
        },
      ]);
      const drmResult = await inspectVideoAssetManifest(drmAssets[0]!, {
        signal: ac.signal,
        urlPolicy: policy,
      });
      expect(drmResult.protectionStatus).toBe("dash_content_protection");
      expect(drmResult.validationStatus).toBe("blocked");
      expect(drmResult.capabilities.canStreamDownload).toBe(false);

      // XXE manifest rejected
      const xxeAssets = groupObservedMedia([
        {
          url: `${lab.primaryOrigin}/neg/xxe.mpd`,
          tabId: 1,
          frameId: 0,
          origin: lab.primaryOrigin,
          pageUrl: `${lab.primaryOrigin}/lab`,
          contentType: "application/dash+xml",
        },
      ]);
      await expect(
        inspectVideoAssetManifest(xxeAssets[0]!, {
          signal: ac.signal,
          urlPolicy: policy,
        }),
      ).rejects.toThrow();

      // Misleading .mp4 serving JSON rejected
      const misleading = classifyMediaSourceEvidence({
        url: `${lab.primaryOrigin}/neg/misleading.mp4`,
        contentType: "application/json",
      });
      expect(misleading.kind).toBe("unresolved_stream");
      expect(misleading.protocol).toBe("unknown");

      // Malformed .mp4 rejected on prefix inspection
      await expect(
        resolveObservedCandidatePrefix(
          `${lab.primaryOrigin}/neg/malformed.mp4`,
          {
            pageUrl: `${lab.primaryOrigin}/lab`,
            urlPolicy: policy,
          },
        ),
      ).rejects.toThrow();

      // HTTP 401 and 403 rejected
      await expect(
        resolveObservedCandidatePrefix(
          `${lab.primaryOrigin}/neg/http-401.mp4`,
          {
            pageUrl: `${lab.primaryOrigin}/lab`,
            urlPolicy: policy,
          },
        ),
      ).rejects.toThrow();
      await expect(
        resolveObservedCandidatePrefix(
          `${lab.primaryOrigin}/neg/http-403.mp4`,
          {
            pageUrl: `${lab.primaryOrigin}/lab`,
            urlPolicy: policy,
          },
        ),
      ).rejects.toThrow();
    });

    it("models cooperative hybrid transport, MediaStream, and cross-origin frame isolation without granting authority", () => {
      const hybrid = buildMediaEvidence({
        identity: {
          tabId: 2,
          frameId: 0,
          origin: lab.primaryOrigin,
          sourceKey: `${lab.primaryOrigin}/hls/master.m3u8`,
        },
        source: {
          url: `${lab.primaryOrigin}/hls/master.m3u8`,
          contentType: "application/vnd.apple.mpegurl",
        },
        httpResponseObserved: true,
        cooperativeStats: {
          source: "cooperative_test_player",
          httpBytes: 12000,
          peerBytes: 24000,
          verified: true,
        },
        now: 1000,
      });
      expect(hybrid.transport).toEqual({
        kind: "hybrid",
        confidence: "confirmed",
      });
      expect(deriveUserFacingDiagnosticState(hybrid)).toBe("manifest_detected");

      const mediaStream = buildMediaEvidence({
        identity: {
          tabId: 2,
          frameId: 0,
          origin: lab.primaryOrigin,
          sourceKey: "element:srcobj-1",
          elementId: "srcobj-1",
        },
        source: { isSrcObject: true },
        isMediaStream: true,
        fromMediaElement: true,
        now: 1000,
      });
      expect(mediaStream.playback).toEqual({
        kind: "media_stream",
        confidence: "confirmed",
      });
      expect(mediaStream.transport).toEqual({
        kind: "unknown",
        confidence: "unknown",
      });
      expect(deriveUserFacingDiagnosticState(mediaStream)).toBe(
        "streaming_unresolved",
      );

      // Cross-origin frame session stays strictly isolated from parent scope
      const registry = createFrameSessionRegistry();
      const gen = "f".repeat(32);
      registry.reconcileParent({
        tabId: 2,
        windowId: 1,
        documentId: "parent-doc",
        origin: lab.primaryOrigin,
        href: `${lab.primaryOrigin}/lab`,
        generation: gen,
      });
      const childId = {
        tabId: 2,
        windowId: 1,
        frameId: 9,
        documentId: "child-cross-doc",
        origin: lab.crossOrigin,
        generation: gen,
      };
      expect(
        registry.registerFrame(childId, "uninspected_cross_origin", 1000),
      ).not.toBeNull();
      const crossMerge = mergeMediaEvidence(hybrid, {
        ...hybrid,
        identity: { ...hybrid.identity, frameId: 9, origin: lab.crossOrigin },
        updatedAt: 2000,
      });
      expect(crossMerge.accepted).toBe(false);
      expect(crossMerge.rejectionReason).toBe("identity_mismatch");
    });
  },
);
