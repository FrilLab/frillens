import { describe, expect, it, vi } from "vitest";
import { groupObservedMedia } from "../lib/video/discovery/media-grouping";
import { VideoDownloadManager } from "../lib/video/download/download-manager";
import {
  computeMediaCapabilities,
  detectFormatFromBytes,
  detectVideoFormat,
} from "../lib/video/inspection/format-detector";
import {
  isVisuallyEmptyFrame,
  selectThumbnailTimestamps,
  VideoThumbnailCache,
} from "../lib/video/preview/thumbnail-generator";
import { evaluateCodecCompatibility } from "../lib/video/processing/codec-compat";
import {
  mp4Box,
  mp4FullBox,
  rewriteFmp4Segment,
  writeUint32BE,
} from "../lib/video/processing/mp4-boxes";
import {
  parseDashManifest,
  parseIso8601Duration,
} from "../lib/video/protocols/dash/dash-parser";
import {
  parseHlsAttributeList,
  parseHlsManifest,
} from "../lib/video/protocols/hls/hls-parser";
import {
  assertMediaDownloadAllowed,
  redactMediaUrl,
  sanitizeVideoFilename,
  validateMediaUrl,
  validateRedirectUrl,
} from "../lib/video/security/media-policy";
import {
  detectProtectedMedia,
  hasMp4ProtectionBoxes,
} from "../lib/video/security/protected-media-detector";
import type { VideoAsset } from "../types/video";

describe("Video Format Detection & Capabilities", () => {
  it("detects formats from magic bytes without URL extensions", () => {
    // MP4 ftyp isom
    const mp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    expect(detectFormatFromBytes(mp4)?.container).toBe("mp4");

    // WebM EBML
    const webm = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
    ]);
    expect(detectFormatFromBytes(webm)?.container).toBe("webm");

    // HLS manifest text
    const hls = new TextEncoder().encode("#EXTM3U\n#EXT-X-VERSION:3\n");
    expect(detectFormatFromBytes(hls)?.protocol).toBe("hls");

    // DASH manifest text
    const dash = new TextEncoder().encode('<?xml version="1.0"?><MPD></MPD>');
    expect(detectFormatFromBytes(dash)?.protocol).toBe("dash");

    // MPEG-TS sync bytes
    const ts = new Uint8Array(377);
    ts[0] = 0x47;
    ts[188] = 0x47;
    ts[376] = 0x47;
    expect(detectFormatFromBytes(ts)?.container).toBe("ts");
  });

  it("detects extensionless endpoints via Content-Type and Content-Disposition", () => {
    const phpMp4 = detectVideoFormat({
      url: "https://media.example.com/get.php?id=42",
      contentType: "video/mp4; codecs=avc1.640028",
    });
    expect(phpMp4.container).toBe("mp4");
    expect(phpMp4.protocol).toBe("progressive");

    const dispWebm = detectVideoFormat({
      url: "https://media.example.com/download",
      contentDisposition: 'attachment; filename="clip.webm"',
    });
    expect(dispWebm.container).toBe("webm");
  });

  it("represents capabilities independently of browser playback", () => {
    const mkvCaps = computeMediaCapabilities({
      protocol: "progressive",
      container: "mkv",
      protectionStatus: "none",
    });
    expect(mkvCaps.canPreview).toBe(false);
    expect(mkvCaps.canDirectDownload).toBe(true);

    const blockedCaps = computeMediaCapabilities({
      protocol: "hls",
      container: "hls",
      protectionStatus: "encrypted_hls",
    });
    expect(blockedCaps.canStreamDownload).toBe(false);
    expect(blockedCaps.canPreview).toBe(false);
  });
});

describe("HLS Manifest Parser", () => {
  it("parses attribute lists with quoted commas", () => {
    const attrs = parseHlsAttributeList(
      'BANDWIDTH=2500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud1"',
    );
    expect(attrs.BANDWIDTH).toBe("2500000");
    expect(attrs.RESOLUTION).toBe("1920x1080");
    expect(attrs.CODECS).toBe("avc1.640028,mp4a.40.2");
    expect(attrs.AUDIO).toBe("aud1");
  });

  it("parses master playlist variants, audio groups, subtitles, and relative URLs", () => {
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Korean",LANGUAGE="ko",DEFAULT=NO,URI="audio/ko.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,FRAME-RATE=30,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac",SUBTITLES="subs"
1080p/index.m3u8`;

    const parsed = parseHlsManifest(
      master,
      "https://cdn.example.com/videos/demo/master.m3u8",
    );
    expect(parsed.kind).toBe("master");
    if (parsed.kind !== "master") return;
    expect(parsed.variants).toHaveLength(2);
    // Sorted highest resolution first
    expect(parsed.variants[0]?.height).toBe(1080);
    expect(parsed.variants[0]?.url).toBe(
      "https://cdn.example.com/videos/demo/1080p/index.m3u8",
    );
    expect(parsed.audioTracks).toHaveLength(2);
    expect(parsed.audioTracks[1]?.language).toBe("ko");
    expect(parsed.subtitleTracks).toHaveLength(1);
    expect(parsed.subtitleTracks[0]?.format).toBe("vtt");
  });

  it("parses media playlist byte ranges, init map, discontinuity, and encryption", () => {
    const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@720
seg1.m4s
#EXT-X-DISCONTINUITY
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"
#EXTINF:4.0,
seg2.m4s
#EXT-X-ENDLIST`;

    const parsed = parseHlsManifest(
      media,
      "https://cdn.example.com/hls/playlist.m3u8",
    );
    expect(parsed.kind).toBe("media");
    if (parsed.kind !== "media") return;
    expect(parsed.isLive).toBe(false);
    expect(parsed.segmentFormat).toBe("fmp4");
    expect(parsed.encryption?.method).toBe("AES-128");
    expect(parsed.segments).toHaveLength(2);
    expect(parsed.segments[0]?.byteRange).toEqual({ start: 720, end: 1719 });
    expect(parsed.segments[0]?.initSegmentByteRange).toEqual({
      start: 0,
      end: 719,
    });
    expect(parsed.segments[1]?.discontinuity).toBe(true);
    expect(parsed.segments[1]?.isEncrypted).toBe(true);
  });
});

describe("DASH MPD Manifest Parser", () => {
  it("parses ISO 8601 durations accurately", () => {
    expect(parseIso8601Duration("PT1H2M3.5S")).toBe(3723.5);
    expect(parseIso8601Duration("PT10S")).toBe(10);
  });

  it("rejects DOCTYPE/ENTITY XML injection attempts", () => {
    const evil = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><MPD></MPD>`;
    expect(() =>
      parseDashManifest(evil, "https://cdn.example.com/video.mpd"),
    ).toThrow("xml_entity_or_doctype_forbidden");
  });

  it.each([
    ["v&amp;lt;", "v&lt;"],
    ["v&amp;#65;", "v&#65;"],
    ["v&#38;#x41;", "v&#x41;"],
    ["v&lt;&gt;&quot;&apos;&amp;", "v<>\"'&"],
    ["v&#65;&#x42;", "vAB"],
  ])("decodes XML attribute entities once: %s", (encoded, expected) => {
    const mpd = `<MPD><Period><AdaptationSet contentType="video">
      <Representation id="${encoded}"><BaseURL>https://cdn.example.com/video.mp4</BaseURL></Representation>
      </AdaptationSet></Period></MPD>`;
    const parsed = parseDashManifest(mpd, "https://cdn.example.com/video.mpd");
    expect(parsed.variants[0]?.representationId).toBe(expected);
  });

  it("decodes BaseURL text without rescanning generated entities", () => {
    const mpd = `<MPD><Period><AdaptationSet contentType="video">
      <Representation id="v"><BaseURL>https://cdn.example.com/literal-&amp;lt;.mp4</BaseURL></Representation>
      </AdaptationSet></Period></MPD>`;
    const parsed = parseDashManifest(mpd, "https://cdn.example.com/video.mpd");
    expect(parsed.variants[0]?.url).toBe(
      "https://cdn.example.com/literal-&lt;.mp4",
    );
  });

  it("parses SegmentTimeline, BaseURL inheritance, separate A/V tracks, and ContentProtection", () => {
    const mpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <BaseURL>https://cdn.example.com/dash/</BaseURL>
  <Period id="p0">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="v1080" bandwidth="4000000" width="1920" height="1080" frameRate="30000/1001" codecs="avc1.640028">
        <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="chunk-$RepresentationID$-$Number%03d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="4000" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <Representation id="a128" bandwidth="128000" audioSamplingRate="48000" codecs="mp4a.40.2">
        <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="chunk-$RepresentationID$-$Number%03d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="4000" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseDashManifest(
      mpd,
      "https://cdn.example.com/manifest.mpd",
    );
    expect(parsed.isLive).toBe(false);
    expect(parsed.duration).toBe(12);
    expect(parsed.variants).toHaveLength(1);
    expect(parsed.variants[0]?.height).toBe(1080);
    expect(parsed.audioTracks).toHaveLength(1);
    expect(parsed.audioTracks[0]?.language).toBe("en");
    expect(parsed.contentProtectionSchemes).toContain(
      "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
    );
    expect(parsed.segmentsByRepId.v1080?.segments).toHaveLength(3);
    expect(parsed.segmentsByRepId.v1080?.segments[0]?.url).toBe(
      "https://cdn.example.com/dash/chunk-v1080-001.m4s",
    );
  });
});

describe("Media Grouping & Deduplication", () => {
  it("groups streaming segments under their parent manifest and preserves query params", () => {
    const grouped = groupObservedMedia([
      {
        url: "https://cdn.example.com/stream/master.m3u8?token=abc",
        tabId: 1,
        contentType: "application/vnd.apple.mpegurl",
      },
      {
        url: "https://cdn.example.com/stream/seg001.ts",
        tabId: 1,
        contentType: "video/mp2t",
      },
      {
        url: "https://cdn.example.com/stream/seg002.ts",
        tabId: 1,
        contentType: "video/mp2t",
      },
      {
        url: "https://cdn.example.com/video.mp4?id=1",
        tabId: 1,
        contentType: "video/mp4",
      },
      {
        url: "https://cdn.example.com/video.mp4?id=2",
        tabId: 1,
        contentType: "video/mp4",
      },
    ]);

    // 1 HLS asset (with 2 attached segments) + 2 distinct progressive videos (query preserved)
    expect(grouped).toHaveLength(3);
    const hls = grouped.find((a) => a.protocol === "hls");
    expect(hls?.observedSegmentCount).toBe(2);
  });
});

describe("Security Policy, Protection & Codec Compatibility", () => {
  it("blocks restricted platforms, private networks, and HTTPS downgrades", () => {
    expect(
      validateMediaUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ").ok,
    ).toBe(false);
    expect(validateMediaUrl("http://127.0.0.1:8080/video.mp4").ok).toBe(false);
    expect(
      validateMediaUrl("http://127.0.0.1:8080/video.mp4", {
        allowLocalhost: true,
      }).ok,
    ).toBe(true);
    expect(
      validateRedirectUrl(
        "https://cdn.example.com/a.mp4",
        "http://cdn.example.com/a.mp4",
      ).ok,
    ).toBe(false);
  });

  it("redacts sensitive query parameters and sanitizes filenames", () => {
    expect(
      redactMediaUrl(
        "https://cdn.example.com/v.mp4?token=secret123&quality=1080",
      ),
    ).toBe("https://cdn.example.com/v.mp4?token=%5BREDACTED%5D&quality=1080");
    expect(sanitizeVideoFilename("../../con.mp4", "mp4")).toBe("video.mp4");
    expect(sanitizeVideoFilename("my:clip*name?.webm", "mp4")).toBe(
      "my_clip_name_.mp4",
    );
  });

  it("detects protected media from EME, HLS, DASH, and MP4 pssh boxes", () => {
    expect(detectProtectedMedia({ hasMediaKeys: true }).blocked).toBe(true);
    expect(
      detectProtectedMedia({ hlsEncryptionMethod: "SAMPLE-AES" }).blocked,
    ).toBe(true);
    expect(detectProtectedMedia({ hlsEncryptionMethod: "NONE" }).blocked).toBe(
      false,
    );

    // Fake MP4 containing a pssh box
    const pssh = new Uint8Array([
      0x00, 0x00, 0x00, 0x10, 0x70, 0x73, 0x73, 0x68, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    expect(hasMp4ProtectionBoxes(pssh)).toBe(true);
  });

  it("never renames incompatible VP8+Vorbis codecs to MP4", () => {
    const compat = evaluateCodecCompatibility({
      container: "webm",
      videoCodec: "vp8",
      audioCodec: "vorbis",
    });
    expect(compat.recommendedExtension).toBe("webm");
    expect(compat.compatibleOutputs).not.toContain("mp4");
  });
});

describe("Download Manager & Thumbnail Cache", () => {
  it("enforces protection policy at the service layer and handles progressive downloads", async () => {
    const nativeMock = vi.fn().mockResolvedValue(42);
    const manager = new VideoDownloadManager({
      downloadNativeUrl: nativeMock,
    });

    const blockedAsset: VideoAsset = {
      id: "vid-blocked",
      tabId: 1,
      filename: "drm.mp4",
      sourceUrl: "https://cdn.example.com/drm.mp4",
      protocol: "progressive",
      container: "mp4",
      variants: [],
      audioTracks: [],
      subtitleTracks: [],
      metadata: {},
      protectionStatus: "eme_protected",
      validationStatus: "blocked",
      thumbnailStatus: "fallback",
      capabilities: computeMediaCapabilities({
        protocol: "progressive",
        container: "mp4",
        protectionStatus: "eme_protected",
      }),
      linkedAssetIds: [],
      observedSegmentCount: 0,
      discoveredAt: Date.now(),
      updatedAt: Date.now(),
    };

    const boundedManager = new VideoDownloadManager({
      persistToSession: false,
    });
    for (let i = 0; i < 75; i++) {
      boundedManager.enqueue(blockedAsset);
    }
    expect(boundedManager.listJobs()).toHaveLength(50);
    boundedManager.clearCompleted();
    expect(boundedManager.listJobs()).toHaveLength(0);
    boundedManager.dispose();

    const blockedJob = manager.enqueue(blockedAsset);
    expect(blockedJob.status).toBe("failed");
    expect(blockedJob.error?.code).toBe("PROTECTED_MEDIA");
    expect(nativeMock).not.toHaveBeenCalled();

    const okAsset: VideoAsset = {
      ...blockedAsset,
      id: "vid-ok",
      filename: "sample.mp4",
      sourceUrl: "https://cdn.example.com/sample.mp4",
      protectionStatus: "none",
      validationStatus: "unknown",
    };

    for (const options of [
      { audioOnly: true },
      { videoOnly: true },
      { outputFormat: "webm" as const },
    ]) {
      const rejected = manager.enqueue(okAsset, options);
      expect(rejected.status).toBe("failed");
      expect(rejected.error?.code).toBe("UNSUPPORTED_CONTAINER");
    }
    expect(nativeMock).not.toHaveBeenCalled();

    const okJob = manager.enqueue(okAsset);
    await new Promise((r) => setTimeout(r, 20));
    expect(nativeMock).toHaveBeenCalledWith(
      "https://cdn.example.com/sample.mp4",
      "sample.mp4",
    );
    expect(manager.getJob(okJob.id)?.status).toBe("completed");
    expect(
      assertMediaDownloadAllowed("https://cdn.example.com/sample.mp4", "none")
        .ok,
    ).toBe(true);

    // Register the retry context before synchronous subscriber notifications.
    const retryNative = vi
      .fn()
      .mockRejectedValueOnce(new Error("first failure"))
      .mockRejectedValueOnce(new Error("second failure"))
      .mockResolvedValueOnce(43);
    const retryManager = new VideoDownloadManager({
      downloadNativeUrl: retryNative,
      persistToSession: false,
    });
    const registered = new Set<string>();
    const register = (job: { id: string }) => {
      registered.add(job.id);
    };
    retryManager.subscribe((jobs) => {
      for (const job of jobs) expect(registered.has(job.id)).toBe(true);
    });
    let attempt = retryManager.enqueue(okAsset, {}, undefined, register);
    for (let i = 0; i < 2; i++) {
      await vi.waitFor(() =>
        expect(retryManager.getJob(attempt.id)?.status).toBe("failed"),
      );
      const next = retryManager.retry(
        attempt.id,
        okAsset,
        {},
        undefined,
        register,
      );
      expect(next).not.toBeNull();
      if (!next) throw new Error("retry was not registered");
      expect(next.id).not.toBe(attempt.id);
      attempt = next;
    }
    await vi.waitFor(() =>
      expect(retryManager.getJob(attempt.id)?.status).toBe("completed"),
    );
    retryManager.dispose();

    let finishNative: (id: number) => void = () => {};
    const pendingNative = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishNative = resolve;
        }),
    );
    const pendingManager = new VideoDownloadManager({
      maxConcurrent: 1,
      downloadNativeUrl: pendingNative,
      persistToSession: false,
    });
    const active = pendingManager.enqueue(okAsset);
    const queued = pendingManager.enqueue(okAsset);
    expect(pendingManager.getJob(queued.id)?.status).toBe("queued");
    pendingManager.dispose();
    expect(pendingManager.getJob(active.id)?.status).toBe("cancelled");
    expect(pendingManager.getJob(queued.id)?.status).toBe("cancelled");
    finishNative(44);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingManager.getJob(active.id)?.status).toBe("cancelled");
    expect(pendingNative).toHaveBeenCalledTimes(1);
  });

  it("selects non-zero thumbnail timestamps, rejects black frames, and bounds LRU cache", () => {
    const timestamps = selectThumbnailTimestamps(60);
    expect(timestamps[0]).toBeGreaterThan(0);

    const blackPixels = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 3; i < blackPixels.length; i += 4) blackPixels[i] = 255;
    expect(
      isVisuallyEmptyFrame({
        data: blackPixels,
        width: 16,
        height: 16,
        colorSpace: "srgb",
      } as ImageData),
    ).toBe(true);

    const cache = new VideoThumbnailCache(10);
    cache.set("a", new Blob([new Uint8Array(6)]), 16, 9, 1);
    cache.set("b", new Blob([new Uint8Array(6)]), 16, 9, 2);
    expect(cache.count).toBe(1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeDefined();
    cache.clear();
    expect(cache.sizeBytes).toBe(0);
  });
});

describe("Fragmented MP4 parser work limits", () => {
  function fragment(
    count: number,
    flags = 0,
    samples: Uint8Array = new Uint8Array(0),
  ) {
    return mp4Box(
      "moof",
      mp4Box(
        "traf",
        mp4FullBox("tfhd", 0, 8, writeUint32BE(1), writeUint32BE(100)),
        mp4FullBox("tfdt", 0, 0, writeUint32BE(0)),
        mp4FullBox("trun", 0, flags, writeUint32BE(count), samples),
      ),
    );
  }

  it("rejects excessive counts and truncated per-sample data", () => {
    expect(() =>
      rewriteFmp4Segment(fragment(0xffffffff), { sequenceNumber: 1 }),
    ).toThrow("invalid_mp4_sample_table");
    expect(() =>
      rewriteFmp4Segment(fragment(2, 0x100, writeUint32BE(100)), {
        sequenceNumber: 1,
      }),
    ).toThrow("invalid_mp4_sample_table");
  });

  it("uses default duration without a per-sample loop", () => {
    expect(
      rewriteFmp4Segment(fragment(500), { sequenceNumber: 1 }).endDecodeTime,
    ).toBe(50_000);
  });
});
