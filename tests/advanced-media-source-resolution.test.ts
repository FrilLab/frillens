import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDomSnapshot } from "../lib/assets/dom";
import {
  canAttemptMediaAcquisition,
  downgradeFailedBlobMediaAsset,
  mediaIdentityKey,
  mergeObservedMediaAsset,
} from "../lib/assets/media-discovery";
import {
  quickMediaSnapshot,
  quickObserver,
} from "../lib/assets/quick-observer";
import { buildVideoAssetsFromFrilLensAssets } from "../lib/video/adapters/asset-bridge";
import {
  buildBaseVideoAsset,
  inspectVideoAssetManifest,
  isVideoDownloadEligible,
} from "../lib/video/adapters/quick-video-manifest";
import { isLikelyMediaSegmentUrl } from "../lib/video/discovery/manifest-detector";
import { groupObservedMedia } from "../lib/video/discovery/media-grouping";
import {
  classifyMediaSourceEvidence,
  resolveObservedCandidatePrefix,
} from "../lib/video/discovery/source-resolution";
import { VideoDownloadManager } from "../lib/video/download/download-manager";
import {
  containerFileExtension,
  evaluateCodecCompatibility,
} from "../lib/video/processing/codec-compat";
import { fetchBoundedMediaRange } from "../lib/video/protocols/progressive/progressive-source";
import { hasMp4ProtectionBoxes } from "../lib/video/security/protected-media-detector";
import type { Asset } from "../types/asset";

function makeMp4Prefix(): Uint8Array<ArrayBuffer> {
  // Minimal valid ftyp box: size=20, 'ftyp', 'isom', minor=0, compat='mp41'
  const buf = new Uint8Array(32);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 20);
  buf.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
  buf.set([0x69, 0x73, 0x6f, 0x6d], 8); // isom
  buf.set([0x6d, 0x70, 0x34, 0x31], 16); // mp41
  return buf;
}

function makeProtectedMp4Prefix(): Uint8Array<ArrayBuffer> {
  // ftyp (20 bytes) + pssh (16 bytes)
  const buf = new Uint8Array(36);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 20);
  buf.set([0x66, 0x74, 0x79, 0x70], 4);
  buf.set([0x69, 0x73, 0x6f, 0x6d], 8);
  view.setUint32(20, 16);
  buf.set([0x70, 0x73, 0x73, 0x68], 24); // pssh
  return buf;
}

describe("advanced media discovery evidence and source resolution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("distinguishes all 7 source-resolution categories without treating MIME as validation", () => {
    const progressive = classifyMediaSourceEvidence({
      url: "https://cdn.test/clip/42",
      contentType: "video/mp4",
      category: "video",
    });
    expect(progressive.kind).toBe("progressive");
    expect(progressive.protocol).toBe("progressive");
    expect(progressive.container).toBe("mp4");
    expect(progressive.validated).toBe(false);
    expect(progressive.evidenceStrength).toBe("mime_only");

    const hls = classifyMediaSourceEvidence({
      url: "https://cdn.test/stream/live",
      contentType: "application/vnd.apple.mpegurl",
    });
    expect(hls.kind).toBe("hls_manifest");
    expect(hls.protocol).toBe("hls");
    expect(hls.validated).toBe(false);

    const dash = classifyMediaSourceEvidence({
      url: "https://cdn.test/stream/manifest.mpd",
    });
    expect(dash.kind).toBe("dash_manifest");
    expect(dash.protocol).toBe("dash");
    expect(dash.validated).toBe(false);
    expect(dash.evidenceStrength).toBe("extension_only");

    const ordinaryBlob = classifyMediaSourceEvidence({
      url: "blob:https://example.test/1111-2222",
      mediaStatus: "stream_or_blob",
    });
    expect(ordinaryBlob.kind).toBe("ordinary_blob");
    expect(ordinaryBlob.protocol).toBe("blob");
    expect(ordinaryBlob.validated).toBe(false);

    const mseLive = classifyMediaSourceEvidence({
      url: "blob:https://example.test/3333-4444",
      isLiveDuration: true,
    });
    expect(mseLive.kind).toBe("mse_stream");
    expect(mseLive.protocol).toBe("mse");

    const srcObj = classifyMediaSourceEvidence({
      url: "",
      isSrcObject: true,
    });
    expect(srcObj.kind).toBe("mse_stream");
    expect(srcObj.protocol).toBe("mse");

    const unresolved = classifyMediaSourceEvidence({
      url: "https://cdn.test/opaque-endpoint",
      contentType: "application/octet-stream",
    });
    expect(unresolved.kind).toBe("unresolved_stream");
    expect(unresolved.protocol).toBe("unknown");
    expect(unresolved.validated).toBe(false);

    const protectedMedia = classifyMediaSourceEvidence({
      url: "https://cdn.test/stream.m3u8",
      hasMediaKeys: true,
    });
    expect(protectedMedia.kind).toBe("protected");
    expect(protectedMedia.protection.blocked).toBe(true);
  });

  it("rejects ordinary JSON, HTML, analytics, and individual streaming segments", () => {
    const jsonApi = classifyMediaSourceEvidence({
      url: "https://api.test/v1/player-config.m3u8",
      contentType: "application/json",
    });
    expect(jsonApi.kind).toBe("unresolved_stream");
    expect(jsonApi.protocol).toBe("unknown");

    const htmlErr = classifyMediaSourceEvidence({
      url: "https://cdn.test/stream.mpd",
      contentType: "text/html; charset=utf-8",
    });
    expect(htmlErr.kind).toBe("unresolved_stream");
    expect(htmlErr.protocol).toBe("unknown");

    expect(
      isLikelyMediaSegmentUrl("https://cdn.test/seg_0001.m4s", "video/mp4"),
    ).toBe(true);
    expect(isLikelyMediaSegmentUrl("https://cdn.test/chunk-001.m4f")).toBe(
      true,
    );
    expect(
      isLikelyMediaSegmentUrl(
        "https://cdn.test/opaque-seg",
        "audio/iso.segment",
      ),
    ).toBe(true);
    expect(
      isLikelyMediaSegmentUrl("https://cdn.test/video.mp4", "video/mp4"),
    ).toBe(false);

    const segResolution = classifyMediaSourceEvidence({
      url: "https://cdn.test/chunk_004.m4s",
      contentType: "video/iso.segment",
    });
    expect(segResolution.isSegment).toBe(true);
  });

  it("resolves extensionless observed candidates via bounded prefix inspection and rejects invalid bodies", async () => {
    const origin = "https://media.test";
    const urlPolicy = {
      isOriginAuthorized: (o: string) => o === origin,
    };

    // 1. Extensionless candidate whose body is HLS (#EXTM3U)
    const hlsPlaylist = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      "#EXTINF:2.0,",
      "/seg0.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(hlsPlaylist, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    );

    const asset: Asset = {
      id: 10,
      name: "play",
      category: "video",
      format: "unknown",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const url = `${origin}/play?id=42`;
    expect(isVideoDownloadEligible(asset, url)).toBe(true);

    const base = buildBaseVideoAsset({
      asset,
      allAssets: [asset],
      tabId: 1,
      pageUrl: origin,
      origin,
      resolveSourceUrl: () => url,
    });
    expect(base?.protocol).toBe("unknown");

    const resolved = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(resolved.protocol).toBe("hls");
    expect(resolved.validationStatus).toBe("validated");
    expect(resolved.capabilities.canStreamDownload).toBe(true);

    // 2. Extensionless candidate whose body is progressive MP4
    fetchMock.mockImplementation(
      async () =>
        new Response(makeMp4Prefix(), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": "bytes 0-31/1048576",
          },
        }),
    );
    const progResolved = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(progResolved.protocol).toBe("progressive");
    expect(progResolved.container).toBe("mp4");
    expect(progResolved.fileSize).toBe(1048576);
    expect(progResolved.validationStatus).toBe("partially_validated");
    expect(progResolved.protectionStatus).toBe("unknown");
    expect(progResolved.capabilities.canDirectDownload).toBe(true);

    // 3. Extensionless candidate with MP4 PSSH protection box is blocked
    fetchMock.mockImplementation(
      async () =>
        new Response(makeProtectedMp4Prefix(), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": "bytes 0-35/1048576",
          },
        }),
    );
    const protectedResolved = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(protectedResolved.protectionStatus).toBe("eme_protected");
    expect(protectedResolved.validationStatus).toBe("blocked");
    expect(protectedResolved.capabilities.canDirectDownload).toBe(false);

    // 4. Candidate with HLS MIME but invalid JSON body is rejected
    fetchMock.mockImplementation(
      async () =>
        new Response('{"error":"not a manifest"}', {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        }),
    );
    const hlsAsset: Asset = {
      id: 11,
      name: "fake.m3u8",
      category: "video",
      format: "hls",
      mediaStatus: "stream_manifest",
      observedMime: "application/vnd.apple.mpegurl",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const hlsBase = buildBaseVideoAsset({
      asset: hlsAsset,
      allAssets: [hlsAsset],
      tabId: 1,
      pageUrl: origin,
      origin,
      resolveSourceUrl: () => `${origin}/fake`,
    });
    await expect(
      inspectVideoAssetManifest(hlsBase!, {
        signal: new AbortController().signal,
        urlPolicy,
      }),
    ).rejects.toMatchObject({ code: "INVALID_MANIFEST" });

    // 5. Conflicting MIME: advertised as HLS MIME, actual body is valid DASH MPD
    const dashXml = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1" bandwidth="500000" width="320" height="240">
        <SegmentTemplate initialization="init.m4s" media="seg-$Number$.m4s" duration="1" timescale="1" startNumber="1"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    fetchMock.mockImplementation(
      async () =>
        new Response(dashXml, {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        }),
    );
    const crossVerified = await inspectVideoAssetManifest(hlsBase!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(crossVerified.protocol).toBe("dash");
    expect(crossVerified.container).toBe("dash");
    expect(crossVerified.validationStatus).toBe("validated");
    expect(crossVerified.variants).toHaveLength(1);
  });

  it("blocks encrypted HLS and protected DASH manifests during inspection", async () => {
    const origin = "https://drm.test";
    const urlPolicy = { isOriginAuthorized: (o: string) => o === origin };

    const encryptedHls = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      '#EXT-X-KEY:METHOD=AES-128,URI="/key.bin"',
      "#EXTINF:2.0,",
      "/seg0.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(encryptedHls, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      }),
    );

    const hlsAsset: Asset = {
      id: 20,
      name: "enc.m3u8",
      category: "video",
      format: "hls",
      mediaStatus: "stream_manifest",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const hlsBase = buildBaseVideoAsset({
      asset: hlsAsset,
      allAssets: [hlsAsset],
      tabId: 1,
      pageUrl: origin,
      origin,
      resolveSourceUrl: () => `${origin}/enc`,
    });
    const hlsRes = await inspectVideoAssetManifest(hlsBase!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(hlsRes.protectionStatus).toBe("encrypted_hls");
    expect(hlsRes.validationStatus).toBe("blocked");
    expect(hlsRes.capabilities.canStreamDownload).toBe(false);

    const protectedDash = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="v1" bandwidth="500000">
        <SegmentTemplate initialization="init.m4s" media="seg-$Number$.m4s" duration="1" timescale="1" startNumber="1"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    fetchMock.mockResolvedValue(
      new Response(protectedDash, {
        status: 200,
        headers: { "content-type": "application/dash+xml" },
      }),
    );
    const dashAsset: Asset = {
      id: 21,
      name: "drm.mpd",
      category: "video",
      format: "dash",
      mediaStatus: "stream_manifest",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const dashBase = buildBaseVideoAsset({
      asset: dashAsset,
      allAssets: [dashAsset],
      tabId: 1,
      pageUrl: origin,
      origin,
      resolveSourceUrl: () => `${origin}/drm`,
    });
    const dashRes = await inspectVideoAssetManifest(dashBase!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(dashRes.protectionStatus).toBe("dash_content_protection");
    expect(dashRes.validationStatus).toBe("blocked");
    expect(dashRes.capabilities.canStreamDownload).toBe(false);
  });

  it("handles cancellation cleanly during bounded candidate prefix resolution", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      resolveObservedCandidatePrefix("https://media.test/opaque", {
        pageUrl: "https://media.test",
        signal: controller.signal,
        urlPolicy: { isOriginAuthorized: () => true },
      }),
    ).rejects.toThrow();
  });

  it("keeps independent same-directory players separate, preserves query params, and avoids segment cards", () => {
    const grouped = groupObservedMedia([
      {
        url: "https://cdn.test/streams/manifest?id=alpha",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        linkedAssetId: 1,
      },
      {
        url: "https://cdn.test/streams/manifest?id=beta",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        linkedAssetId: 2,
      },
      // Duplicate of alpha with poster & duration should merge into alpha only
      {
        url: "https://cdn.test/streams/manifest?id=alpha",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        posterUrl: "https://cdn.test/poster-alpha.jpg",
        duration: 120,
        linkedAssetId: 1,
      },
      // Ambiguous same-directory segments without explicit manifestUrl must not be guessed onto beta
      {
        url: "https://cdn.test/streams/seg_001.ts",
        tabId: 1,
        contentType: "video/mp2t",
      },
      {
        url: "https://cdn.test/streams/seg_002.m4s",
        tabId: 1,
        contentType: "video/iso.segment",
      },
      // Segment with explicit manifestUrl associates only with alpha
      {
        url: "https://cdn.test/streams/seg_003.ts",
        tabId: 1,
        contentType: "video/mp2t",
        manifestUrl: "https://cdn.test/streams/manifest?id=alpha",
      },
    ]);

    expect(grouped).toHaveLength(2);
    const alpha = grouped.find(
      (g) => g.sourceUrl === "https://cdn.test/streams/manifest?id=alpha",
    );
    const beta = grouped.find(
      (g) => g.sourceUrl === "https://cdn.test/streams/manifest?id=beta",
    );
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(alpha!.id).not.toBe(beta!.id);
    expect(alpha!.posterUrl).toBe("https://cdn.test/poster-alpha.jpg");
    expect(alpha!.duration).toBe(120);
    expect(alpha!.observedSegmentCount).toBe(1);
    expect(beta!.observedSegmentCount).toBe(0);
    expect(beta!.posterUrl).toBeUndefined();
  });

  it("preserves progressive MIME across Asset -> VideoAsset and marks unresolved_stream non-downloadable", () => {
    const extensionlessMp4: Asset = {
      id: 30,
      name: "clip",
      category: "video",
      format: "mp4",
      observedMime: "video/mp4",
      size: null,
      observedSize: 500_000,
      readable: true,
      sources: ["dom"],
    };
    const mseStream: Asset = {
      id: 31,
      name: "video-31",
      category: "video",
      format: "unknown",
      mediaStatus: "unresolved_stream",
      size: null,
      readable: false,
      sources: ["dom", "blob"],
    };

    expect(
      isVideoDownloadEligible(mseStream, "blob:https://example.test/mse"),
    ).toBe(false);

    const videos = buildVideoAssetsFromFrilLensAssets({
      assets: [extensionlessMp4, mseStream],
      tabId: 1,
      pageUrl: "https://example.test",
      origin: "https://example.test",
      resolveSourceUrl: (a) =>
        a.id === 30
          ? "https://example.test/media/stream-30"
          : "blob:https://example.test/mse-31",
    });

    const mp4Video = videos.find((v) => v.linkedAssetIds.includes(30));
    expect(mp4Video?.protocol).toBe("progressive");
    expect(mp4Video?.container).toBe("mp4");
    expect(mp4Video?.capabilities.canDirectDownload).toBe(true);

    const mseVideo = videos.find((v) => v.linkedAssetIds.includes(31));
    expect(mseVideo?.protocol).toBe("mse");
    expect(mseVideo?.capabilities.canDirectDownload).toBe(false);
    expect(mseVideo?.capabilities.canStreamDownload).toBe(false);
    expect(mseVideo?.capabilities.canPreview).toBe(false);
  });

  it("downgrades failed local Blob media fetch to unresolved_stream while preserving protected status", () => {
    const assets = new Map<number, Asset>([
      [
        1,
        {
          id: 1,
          name: "video-1",
          category: "video",
          format: "unknown",
          mediaStatus: "stream_or_blob",
          size: null,
          readable: true,
          sources: ["dom", "blob"],
        },
      ],
      [
        2,
        {
          id: 2,
          name: "video-2",
          category: "video",
          format: "unknown",
          mediaStatus: "protected",
          size: null,
          readable: false,
          sources: ["dom", "blob"],
        },
      ],
    ]);
    const readers = new Map<number, unknown>([[1, () => {}]]);
    const mediaSources = new Map<number, string>([
      [1, "blob:https://example.test/mse"],
    ]);

    expect(
      downgradeFailedBlobMediaAsset(1, "fetch_failed_or_blocked", {
        assets,
        readers,
        mediaSources,
      }),
    ).toBe(true);
    expect(assets.get(1)?.mediaStatus).toBe("unresolved_stream");
    expect(assets.get(1)?.readable).toBe(false);
    expect(readers.has(1)).toBe(false);
    expect(mediaSources.has(1)).toBe(false);

    // Protected assets must never be downgraded
    expect(
      downgradeFailedBlobMediaAsset(2, "fetch_failed_or_blocked", {
        assets,
        readers,
        mediaSources,
      }),
    ).toBe(false);
    expect(assets.get(2)?.mediaStatus).toBe("protected");

    // Merging late metadata must never downgrade unresolved_stream back to stream_or_blob
    const merged = mergeObservedMediaAsset(
      assets.get(1)!,
      {
        url: "blob:https://example.test/mse",
        format: "unknown",
        category: "video",
        status: "stream_or_blob",
        duration: 45,
      },
      undefined,
    );
    expect(merged.mediaStatus).toBe("unresolved_stream");
    expect(merged.duration).toBe(45);
    expect(merged.readable).toBe(false);
  });
});

describe("quickObserver dynamic Blob, MSE, and extensionless progressive discovery", () => {
  let dom: JSDOM;
  const origin = "https://example.test";

  beforeEach(() => {
    vi.useFakeTimers();
    dom = new JSDOM("<body></body>", { url: origin });
    for (const key of [
      "window",
      "document",
      "location",
      "NodeFilter",
      "Element",
      "HTMLImageElement",
      "HTMLVideoElement",
      "MutationObserver",
    ] as const) {
      vi.stubGlobal(key, key === "window" ? dom.window : dom.window[key]);
    }
    vi.stubGlobal("PerformanceObserver", undefined);
  });

  afterEach(() => {
    quickObserver("stop", origin);
    dom.window.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("discovers dynamically added Blob, live MSE, srcObject, and extensionless progressive media", () => {
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([
      {
        name: `${origin}/stream/prog-42`,
        entryType: "resource",
        initiatorType: "video",
        responseStatus: 200,
        decodedBodySize: 204800,
        contentType: "video/mp4",
      } as PerformanceResourceTiming & { contentType: string },
      // JSON endpoint with .m3u8 in path must be rejected
      {
        name: `${origin}/api/config.m3u8`,
        entryType: "resource",
        initiatorType: "fetch",
        responseStatus: 200,
        decodedBodySize: 512,
        contentType: "application/json",
      } as PerformanceResourceTiming & { contentType: string },
      // Chromium minimizes application/dash+xml to application/xml in Resource Timing
      {
        name: `${origin}/dash/opaque-manifest`,
        entryType: "resource",
        initiatorType: "fetch",
        responseStatus: 200,
        decodedBodySize: 2048,
        contentType: "application/xml",
      } as PerformanceResourceTiming & { contentType: string },
      // Generic XML/RSS endpoints with application/xml must NOT be admitted as DASH
      {
        name: `${origin}/feed.xml`,
        entryType: "resource",
        initiatorType: "fetch",
        responseStatus: 200,
        decodedBodySize: 2048,
        contentType: "application/xml",
      } as PerformanceResourceTiming & { contentType: string },
      {
        name: `${origin}/api/profile`,
        entryType: "resource",
        initiatorType: "fetch",
        responseStatus: 200,
        decodedBodySize: 512,
        contentType: "application/xml",
      } as PerformanceResourceTiming & { contentType: string },
    ]);

    // 1. Extensionless progressive <video>
    const progVideo = document.createElement("video");
    progVideo.src = `${origin}/stream/prog-42`;
    document.body.append(progVideo);

    expect(quickObserver("start", origin)).toBe(true);

    // 2. Dynamically added ordinary Blob <video> (valid browser UUID blob URL)
    const ordinaryBlobUrl = `blob:${origin}/11111111-1111-4111-8111-111111111111`;
    const blobVideo = document.createElement("video");
    blobVideo.src = ordinaryBlobUrl;
    document.body.append(blobVideo);
    blobVideo.dispatchEvent(new dom.window.Event("loadstart"));

    // 3. Dynamically added live MSE Blob <video> (duration = Infinity, readyState = 1)
    const liveMseBlobUrl = `blob:${origin}/22222222-2222-4222-8222-222222222222`;
    const mseVideo = document.createElement("video");
    mseVideo.src = liveMseBlobUrl;
    Object.defineProperties(mseVideo, {
      duration: { value: Number.POSITIVE_INFINITY },
      readyState: { value: 1 },
    });
    document.body.append(mseVideo);
    mseVideo.dispatchEvent(new dom.window.Event("loadedmetadata"));

    // 4. Dynamically added srcObject <video>
    const srcObjVideo = document.createElement("video");
    Object.defineProperty(srcObjVideo, "srcObject", { value: {} });
    document.body.append(srcObjVideo);
    srcObjVideo.dispatchEvent(new dom.window.Event("loadstart"));

    const media = parseDomSnapshot(quickMediaSnapshot(origin)).media ?? [];
    expect(media).toContainEqual(
      expect.objectContaining({
        url: `${origin}/stream/prog-42`,
        format: "mp4",
        observedMime: "video/mp4",
        observedSize: 204800,
      }),
    );
    expect(media).toContainEqual(
      expect.objectContaining({
        url: ordinaryBlobUrl,
        status: "stream_or_blob",
      }),
    );
    expect(media).toContainEqual(
      expect.objectContaining({
        url: liveMseBlobUrl,
        status: "unresolved_stream",
      }),
    );
    expect(media).toContainEqual(
      expect.objectContaining({
        url: "",
        status: "unresolved_stream",
      }),
    );
    expect(media.some((m) => m.url.includes("config.m3u8"))).toBe(false);
    expect(media).toContainEqual(
      expect.objectContaining({
        url: `${origin}/dash/opaque-manifest`,
        format: "dash",
        status: "stream_manifest",
      }),
    );
    expect(media.some((m) => m.url.includes("feed.xml"))).toBe(false);
    expect(media.some((m) => m.url.includes("/api/profile"))).toBe(false);

    // 5. Late encrypted event marks the MSE blob video protected
    mseVideo.dispatchEvent(new dom.window.Event("encrypted"));
    const afterEncrypted =
      parseDomSnapshot(quickMediaSnapshot(origin)).media ?? [];
    expect(afterEncrypted).toContainEqual(
      expect.objectContaining({
        url: liveMseBlobUrl,
        status: "protected",
      }),
    );
  });

  it("assigns stable distinct identities to simultaneous srcObject video and audio elements", () => {
    expect(quickObserver("start", origin)).toBe(true);
    const v1 = document.createElement("video");
    const v2 = document.createElement("video");
    const a1 = document.createElement("audio");
    Object.defineProperty(v1, "srcObject", { value: { id: "s1" } });
    Object.defineProperty(v2, "srcObject", { value: { id: "s2" } });
    Object.defineProperty(a1, "srcObject", { value: { id: "s3" } });
    document.body.append(v1, v2, a1);
    v1.dispatchEvent(new dom.window.Event("loadstart"));
    v2.dispatchEvent(new dom.window.Event("loadstart"));
    a1.dispatchEvent(new dom.window.Event("loadstart"));

    const first = parseDomSnapshot(quickMediaSnapshot(origin)).media ?? [];
    expect(first).toHaveLength(3);
    const ids = new Set(first.map((m) => mediaIdentityKey(m)));
    expect(ids.size).toBe(3);
    expect(first.every((m) => m.url === "")).toBe(true);
    expect(first.filter((m) => m.category === "audio")).toHaveLength(1);
    expect(first.filter((m) => m.category === "video")).toHaveLength(2);

    // Repeated events preserve identical element IDs (no duplicates)
    v1.dispatchEvent(new dom.window.Event("loadedmetadata"));
    const second = parseDomSnapshot(quickMediaSnapshot(origin)).media ?? [];
    expect(second).toHaveLength(3);

    // Encrypted event on v1 marks only v1 protected, leaving v2 unresolved_stream
    v1.dispatchEvent(new dom.window.Event("encrypted"));
    const afterEnc = parseDomSnapshot(quickMediaSnapshot(origin)).media ?? [];
    expect(afterEnc.filter((m) => m.status === "protected")).toHaveLength(1);
    expect(
      afterEnc.filter((m) => m.status === "unresolved_stream"),
    ).toHaveLength(2);
  });
});

describe("hardening regressions: single source of truth, protection contract, range lifecycle, and filenames", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces single source of truth across Asset -> VideoAsset for misleading MIME/extensions and conflicting duplicates", () => {
    const grouped = groupObservedMedia([
      {
        url: "https://api.test/config.m3u8",
        tabId: 1,
        contentType: "application/json",
        linkedAssetId: 101,
      },
      {
        url: "https://api.test/page.mp4",
        tabId: 1,
        contentType: "text/html; charset=utf-8",
        linkedAssetId: 102,
      },
      // Duplicate with conflicting protection: unprotected first, then protected
      {
        url: "https://cdn.test/stream.m3u8",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        linkedAssetId: 103,
      },
      {
        url: "https://cdn.test/stream.m3u8",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        hasMediaKeys: true,
        linkedAssetId: 103,
      },
      // Duplicate with weaker evidence after protected must never downgrade
      {
        url: "https://cdn.test/stream.m3u8",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        linkedAssetId: 103,
      },
      // Unknown first, then promoted to HLS on second observation
      {
        url: "https://cdn.test/opaque-stream",
        tabId: 1,
        linkedAssetId: 104,
      },
      {
        url: "https://cdn.test/opaque-stream",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
        linkedAssetId: 104,
      },
    ]);

    const jsonFake = grouped.find((g) => g.linkedAssetIds.includes(101));
    expect(jsonFake?.protocol).toBe("unknown");
    expect(jsonFake?.container).toBe("unknown");
    expect(jsonFake?.capabilities.canStreamDownload).toBe(false);
    expect(jsonFake?.capabilities.canDirectDownload).toBe(false);

    const htmlFake = grouped.find((g) => g.linkedAssetIds.includes(102));
    expect(htmlFake?.protocol).toBe("unknown");
    expect(htmlFake?.container).toBe("unknown");
    expect(htmlFake?.capabilities.canDirectDownload).toBe(false);

    const protectedStream = grouped.find((g) => g.linkedAssetIds.includes(103));
    expect(protectedStream?.protectionStatus).toBe("eme_protected");
    expect(protectedStream?.validationStatus).toBe("blocked");
    expect(protectedStream?.capabilities.canStreamDownload).toBe(false);

    const promoted = grouped.find((g) => g.linkedAssetIds.includes(104));
    expect(promoted?.protocol).toBe("hls");
    expect(promoted?.manifestUrl).toBe("https://cdn.test/opaque-stream");
    expect(promoted?.filename).toBe("opaque-stream.mp4");
  });

  it("gates dynamic progressive media acquisition strictly on authorization and protection policy", () => {
    const sameOriginUrl = new URL("https://example.test/stream/42");
    const crossOriginUrl = new URL("https://cdn.other.test/stream/42");

    expect(
      canAttemptMediaAcquisition({
        format: "unknown",
        mediaStatus: undefined,
        url: sameOriginUrl,
        isBlob: false,
        origin: "https://example.test",
        external: false,
      }),
    ).toBe(false);

    expect(
      canAttemptMediaAcquisition({
        format: "mp4",
        mediaStatus: undefined,
        url: sameOriginUrl,
        isBlob: false,
        origin: "https://example.test",
        external: false,
      }),
    ).toBe(true);

    expect(
      canAttemptMediaAcquisition({
        format: "mp4",
        mediaStatus: undefined,
        url: crossOriginUrl,
        isBlob: false,
        origin: "https://example.test",
        external: false,
      }),
    ).toBe(false);

    expect(
      canAttemptMediaAcquisition({
        format: "mp4",
        mediaStatus: "protected",
        url: sameOriginUrl,
        isBlob: false,
        origin: "https://example.test",
        external: true,
      }),
    ).toBe(false);
  });

  it("blocks queued and retried downloads when late protection arrives and detects nested MP4 protection boxes", () => {
    // Nested moov -> udta -> meta (FullBox 4-byte flags) -> pssh
    const nested = new Uint8Array(56);
    const view = new DataView(nested.buffer);
    view.setUint32(0, 56);
    nested.set([0x6d, 0x6f, 0x6f, 0x76], 4); // moov
    view.setUint32(8, 48);
    nested.set([0x75, 0x64, 0x74, 0x61], 12); // udta
    view.setUint32(16, 40);
    nested.set([0x6d, 0x65, 0x74, 0x61], 20); // meta (FullBox)
    view.setUint32(28, 28);
    nested.set([0x70, 0x73, 0x73, 0x68], 32); // pssh
    expect(hasMp4ProtectionBoxes(nested)).toBe(true);

    const manager = new VideoDownloadManager({
      persistToSession: false,
      urlPolicy: { isOriginAuthorized: () => true },
      downloadNativeUrl: async () => 1,
    });
    const [videoAsset] = groupObservedMedia([
      {
        url: "https://media.test/clip.mp4",
        tabId: 1,
        contentType: "video/mp4",
        linkedAssetId: 50,
      },
    ]);
    manager.blockAsset(videoAsset!.id, "late_eme_event");
    const rejectedJob = manager.enqueue(videoAsset!, {});
    expect(rejectedJob.status).toBe("failed");
    expect(rejectedJob.error?.code).toBe("PROTECTED_MEDIA");
    manager.dispose();
  });

  it("enforces bounded range lifecycle: malformed Content-Range, mismatched start, timeout, and ignored Range", async () => {
    const url = "https://media.test/clip";
    const opts = { isOriginAuthorized: () => true };

    // 1. Malformed Content-Range on 206
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(new Uint8Array(16), {
        status: 206,
        headers: { "content-range": "bytes bad-header" },
      }),
    );
    await expect(
      fetchBoundedMediaRange(url, { start: 0, end: 15 }, 64, undefined, opts),
    ).rejects.toMatchObject({ code: "INVALID_MEDIA" });

    // 2. Mismatched Content-Range start on 206
    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array(16), {
        status: 206,
        headers: { "content-range": "bytes 8-23/100" },
      }),
    );
    await expect(
      fetchBoundedMediaRange(url, { start: 0, end: 15 }, 64, undefined, opts),
    ).rejects.toMatchObject({ code: "INVALID_MEDIA" });

    // 3. Delayed headers timeout
    fetchMock.mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    await expect(
      fetchBoundedMediaRange(url, { start: 0, end: 15 }, 64, undefined, {
        ...opts,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });

    // 4. Ignored Range (HTTP 200) caps buffered bytes to limit
    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array(1024), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "1024" },
      }),
    );
    const res200 = await fetchBoundedMediaRange(
      url,
      { start: 0, end: 31 },
      32,
      undefined,
      opts,
    );
    expect(res200.serverIgnoredRange).toBe(true);
    expect(res200.bytes.byteLength).toBe(32);
  });

  it("preserves accurate container extensions and never labels WebM or audio as .mp4", async () => {
    expect(containerFileExtension("unknown")).toBeUndefined();
    expect(containerFileExtension("webm")).toBe("webm");
    expect(containerFileExtension("webm_audio")).toBe("webm");
    expect(containerFileExtension("mp3")).toBe("mp3");
    expect(containerFileExtension("wav")).toBe("wav");
    expect(containerFileExtension("flac")).toBe("flac");
    expect(containerFileExtension("ogg")).toBe("ogg");
    expect(containerFileExtension("mkv")).toBe("mkv");

    expect(
      evaluateCodecCompatibility({ container: "webm" }).recommendedExtension,
    ).toBe("webm");
    expect(
      evaluateCodecCompatibility({ container: "mp3" }).recommendedExtension,
    ).toBe("mp3");
    expect(
      evaluateCodecCompatibility({ container: "wav" }).recommendedExtension,
    ).toBe("wav");
    expect(
      evaluateCodecCompatibility({ container: "flac" }).recommendedExtension,
    ).toBe("flac");
    expect(
      evaluateCodecCompatibility({ container: "mkv" }).recommendedExtension,
    ).toBe("mkv");

    // Extensionless WebM resolved via prefix inspection gets .webm filename
    const webmPrefix = new Uint8Array(32);
    webmPrefix.set([0x1a, 0x45, 0xdf, 0xa3], 0);
    webmPrefix.set([0x77, 0x65, 0x62, 0x6d], 12); // "webm"
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(webmPrefix, {
        status: 206,
        headers: {
          "content-type": "application/octet-stream",
          "content-range": "bytes 0-31/200000",
        },
      }),
    );
    const unknownAsset: Asset = {
      id: 90,
      name: "clip-90",
      category: "video",
      format: "unknown",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const base = buildBaseVideoAsset({
      asset: unknownAsset,
      allAssets: [unknownAsset],
      tabId: 1,
      pageUrl: "https://media.test",
      origin: "https://media.test",
      resolveSourceUrl: () => "https://media.test/clip-90",
    });
    expect(base?.filename).toBe("clip-90");
    const resolved = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy: { isOriginAuthorized: () => true },
    });
    expect(resolved.container).toBe("webm");
    expect(resolved.filename).toBe("clip-90.webm");
  });
});
