import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { parseDomSnapshot } from "../lib/assets/dom";
import {
  quickMediaSnapshot,
  quickObserver,
} from "../lib/assets/quick-observer";
import { buildVideoAssetsFromFrilLensAssets } from "../lib/video/adapters/asset-bridge";
import {
  buildBaseVideoAsset,
  inspectVideoAssetManifest,
} from "../lib/video/adapters/quick-video-manifest";
import { deriveUserFacingDiagnosticState } from "../lib/video/awareness/media-state";
import {
  classifyMediaSourceEvidence,
  resolveObservedCandidatePrefix,
} from "../lib/video/discovery/source-resolution";
import { VideoDownloadManager } from "../lib/video/download/download-manager";
import {
  areFmp4InitSegmentsCompatible,
  inspectStreamingSegmentBytes,
  validateIsoBmffStructure,
  validateMpegTsStructure,
} from "../lib/video/inspection/container-validator";
import { detectFormatFromBytes } from "../lib/video/inspection/format-detector";
import { fetchSegmentsOrdered } from "../lib/video/processing/segment-fetcher";
import {
  runDashVodPipeline,
  runHlsVodPipeline,
} from "../lib/video/processing/stream-pipeline";
import { parseHlsManifest } from "../lib/video/protocols/hls/hls-parser";
import { createStreamingMediaSink } from "../lib/video/storage/streaming-file-writer";
import type { Asset } from "../types/asset";
import type { VideoAsset } from "../types/video";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function ffprobeAndDecode(filePath: string) {
  execFileSync(
    "ffmpeg",
    ["-v", "error", "-xerror", "-i", filePath, "-f", "null", "-"],
    { stdio: "pipe" },
  );
  const raw = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=format_name,duration:stream=codec_type,codec_name,width,height",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(raw) as {
    format?: { format_name?: string; duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
    }>;
  };
  return {
    formatName: parsed.format?.format_name ?? "",
    duration: Number.parseFloat(parsed.format?.duration ?? "0"),
    streams: (parsed.streams ?? []).map((s) => ({
      codecType: s.codec_type ?? "",
      codecName: s.codec_name ?? "",
      ...(s.width ? { width: s.width } : {}),
      ...(s.height ? { height: s.height } : {}),
    })),
  };
}

const FFMPEG_AVAILABLE = hasFfmpeg();
if (process.env.FRILLENS_REQUIRE_FFMPEG === "1" && !FFMPEG_AVAILABLE) {
  throw new Error(
    "FRILLENS_REQUIRE_FFMPEG=1 set but ffmpeg/ffprobe unavailable",
  );
}

describe("P0.2 / P0.3 / P0.4 / P0.5 / P0.6 / P0.7 video compatibility contracts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects single-byte 0x47 text, JPEG images, HTML, JSON, AVIF, and truncated MP4", () => {
    // 1. Short text starting with 'G' (0x47) must NEVER match MPEG-TS
    const gifText = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
    expect(validateMpegTsStructure(gifText).valid).toBe(false);
    expect(detectFormatFromBytes(gifText)).toBeNull();

    const httpGet = new TextEncoder().encode("GET /index.html HTTP/1.1\r\n");
    expect(validateMpegTsStructure(httpGet).valid).toBe(false);
    expect(detectFormatFromBytes(httpGet)).toBeNull();

    // 2. Real JPEG header served as video/mp4 must NOT classify as video
    const jpegBytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    expect(detectFormatFromBytes(jpegBytes)).toBeNull();
    const jpegRes = classifyMediaSourceEvidence({
      url: "https://media.test/photo.mp4",
      contentType: "video/mp4",
      headerBytes: jpegBytes,
    });
    expect(jpegRes.validated).toBe(false);
    expect(jpegRes.protocol).toBe("unknown");
    expect(jpegRes.mediaRole).toBe("image");
    expect(jpegRes.contradictoryMetadata).toBe(true);

    // 3. HTML error page presented as video/mp4 must NOT fall back to advisory MIME
    const htmlBytes = new TextEncoder().encode(
      "<!DOCTYPE html><html><body>404 Not Found</body></html>",
    );
    const htmlRes = classifyMediaSourceEvidence({
      url: "https://media.test/broken.mp4",
      contentType: "video/mp4",
      headerBytes: htmlBytes,
    });
    expect(htmlRes.validated).toBe(false);
    expect(htmlRes.protocol).toBe("unknown");
    expect(htmlRes.mediaRole).toBe("non_media");

    // 4. JSON response presented as manifest must NOT classify as manifest
    const jsonBytes = new TextEncoder().encode('{"error":"unauthorized"}');
    const jsonRes = classifyMediaSourceEvidence({
      url: "https://media.test/playlist.m3u8",
      contentType: "application/vnd.apple.mpegurl",
      headerBytes: jsonBytes,
    });
    expect(jsonRes.validated).toBe(false);
    expect(jsonRes.protocol).toBe("unknown");
    expect(jsonRes.mediaRole).toBe("non_media");

    // 5. AVIF image (ftyp avif) must NOT classify as MP4 video
    const avifBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
      0x00, 0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31,
    ]);
    expect(detectFormatFromBytes(avifBytes)).toBeNull();

    // 6. Truncated MP4 (declared box size exceeds totalLength) must be rejected
    const truncatedMp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x40, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
      0x00, 0x00, 0x02, 0x00,
    ]);
    const truncCheck = validateIsoBmffStructure(truncatedMp4, {
      allowPrefixOnly: true,
      totalLength: truncatedMp4.byteLength,
    });
    expect(truncCheck.valid).toBe(false);
    const truncRes = classifyMediaSourceEvidence({
      url: "https://media.test/trunc.mp4",
      contentType: "video/mp4",
      headerBytes: truncatedMp4,
      totalLength: truncatedMp4.byteLength,
    });
    expect(truncRes.validated).toBe(false);
    expect(truncRes.protocol).toBe("unknown");

    // 7. Ordinary non-media binary (random bytes)
    const binBytes = new Uint8Array([
      0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
    ]);
    const binRes = classifyMediaSourceEvidence({
      url: "https://media.test/blob.bin",
      contentType: "application/octet-stream",
      headerBytes: binBytes,
    });
    expect(binRes.validated).toBe(false);
    expect(binRes.protocol).toBe("unknown");
    expect(binRes.mediaRole).toBe("non_media");
  });

  it("keeps HLS segmentFormat as unknown when neither EXT-X-MAP nor recognized extension is present", () => {
    const misleadingSegPlaylist = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      "#EXTINF:1.0,",
      "frame_000.jpg",
      "#EXTINF:1.0,",
      "frame_001.jpg",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const parsed = parseHlsManifest(
      misleadingSegPlaylist,
      "https://cdn.test/hls/index.m3u8",
    );
    expect(parsed.kind).toBe("media");
    if (parsed.kind === "media") {
      expect(parsed.segmentFormat).toBe("unknown");
      expect(parsed.hasInitSegment).toBe(false);
    }
  });

  it("differentiates harmless unknown HLS tags from proprietary protection-dependent and unsupported tags", () => {
    // Harmless unknown tags (RFC 8216 optional tags)
    const harmless = parseHlsManifest(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        "#EXT-X-CUE-OUT:30",
        "#EXT-X-CUSTOM-ANALYTICS:region=us",
        "#EXTINF:1.0,",
        "seg_000.ts",
        "#EXT-X-ENDLIST",
      ].join("\n"),
      "https://cdn.test/harmless.m3u8",
    );
    expect(harmless.tagDiagnostics.harmlessUnknownTags).toContain(
      "#EXT-X-CUE-OUT",
    );
    expect(harmless.tagDiagnostics.harmlessUnknownTags).toContain(
      "#EXT-X-CUSTOM-ANALYTICS",
    );
    expect(harmless.tagDiagnostics.protectionDependentTags).toHaveLength(0);
    expect(harmless.tagDiagnostics.unsupportedFeatures).toHaveLength(0);

    // Proprietary protection-dependent tag (no EXT-X-KEY present!)
    const proprietary = parseHlsManifest(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        '#EXT-X-PROPRIETARY-DRM-TOKEN:SESSION="opaque",MODE="cipher"',
        "#EXTINF:1.0,",
        "seg_000.ts",
        "#EXT-X-ENDLIST",
      ].join("\n"),
      "https://cdn.test/proprietary.m3u8",
    );
    expect(proprietary.encryption).toBeUndefined();
    expect(proprietary.tagDiagnostics.protectionDependentTags).toContain(
      "#EXT-X-PROPRIETARY-DRM-TOKEN",
    );

    // Unsupported mandatory HLS feature (#EXT-X-I-FRAMES-ONLY, #EXT-X-SKIP, {$var})
    const unsupported = parseHlsManifest(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:2",
        "#EXT-X-I-FRAMES-ONLY",
        "#EXTINF:1.0,",
        "https://cdn.test/{$token}/seg_000.ts",
        "#EXT-X-ENDLIST",
      ].join("\n"),
      "https://cdn.test/unsupported.m3u8",
    );
    expect(unsupported.tagDiagnostics.unsupportedFeatures).toContain(
      "#EXT-X-I-FRAMES-ONLY",
    );
    expect(unsupported.tagDiagnostics.unsupportedFeatures).toContain(
      "EXT-X-DEFINE_URI",
    );
  });

  it("scans protection tags between a variant declaration and its URI", () => {
    const parsed = parseHlsManifest(
      [
        "#EXTM3U",
        "#EXT-X-STREAM-INF:BANDWIDTH=800000",
        "#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"test-key\"",
        "#EXT-X-PROPRIETARY-DRM-TOKEN:MODE=cipher",
        "variant.m3u8",
      ].join("\n"),
      "https://cdn.test/master.m3u8",
    );
    expect(parsed.encryption?.method).toBe("AES-128");
    expect(parsed.tagDiagnostics.protectionDependentTags).toContain(
      "#EXT-X-PROPRIETARY-DRM-TOKEN",
    );
  });

  it("does NOT silently swallow failed child-playlist inspection and preserves parent metadata (P0.4)", async () => {
    const origin = "https://hls.test";
    const urlPolicy = { isOriginAuthorized: (o: string) => o === origin };
    const masterText = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2"',
      "/variants/360p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2"',
      "/variants/180p.m3u8",
    ].join("\n");

    let childStatus = 403;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/master.m3u8")) {
        return new Response(masterText, {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      if (url.endsWith("/variants/360p.m3u8")) {
        if (childStatus === 200) {
          return new Response(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n/seg0.ts\n#EXT-X-ENDLIST\n",
            {
              status: 200,
              headers: { "content-type": "application/vnd.apple.mpegurl" },
            },
          );
        }
        return new Response("Denied", { status: childStatus });
      }
      return new Response("Not Found", { status: 404 });
    });

    const asset: Asset = {
      id: 100,
      name: "master.m3u8",
      category: "video",
      format: "hls",
      mediaStatus: "stream_manifest",
      observedMime: "application/vnd.apple.mpegurl",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const base = buildBaseVideoAsset({
      asset,
      allAssets: [asset],
      tabId: 1,
      pageUrl: origin,
      origin,
      resolveSourceUrl: () => `${origin}/master.m3u8`,
    });
    expect(base).not.toBeNull();

    // 1. Child returns 403 -> preserve parent variants, disable download, report PERMISSION_DENIED
    const failed = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(failed.variants).toHaveLength(2);
    expect(failed.validationStatus).toBe("partially_validated");
    expect(failed.capabilities.canStreamDownload).toBe(false);
    expect(failed.capabilities.canPreview).toBe(false);
    expect(failed.capabilities.canRecordLive).toBe(false);
    expect(failed.manifestInspection?.masterParsed).toBe(true);
    expect(failed.manifestInspection?.selectedVariantInspected).toBe(false);
    expect(failed.manifestInspection?.childFailureCode).toBe(
      "PERMISSION_DENIED",
    );
    expect(
      deriveUserFacingDiagnosticState(failed.evidence!, {
        manifestInspection: failed.manifestInspection,
      }),
    ).toBe("access_denied");

    // 2. Child returns 410 Gone -> SOURCE_EXPIRED
    childStatus = 410;
    const expired = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(expired.capabilities.canStreamDownload).toBe(false);
    expect(expired.manifestInspection?.childFailureCode).toBe("SOURCE_EXPIRED");
    expect(
      deriveUserFacingDiagnosticState(expired.evidence!, {
        manifestInspection: expired.manifestInspection,
      }),
    ).toBe("source_expired");

    // 3. Explicit retry once child recovers -> succeeds!
    childStatus = 200;
    const recovered = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(recovered.validationStatus).toBe("validated");
    expect(recovered.capabilities.canStreamDownload).toBe(true);
    expect(recovered.manifestInspection?.selectedVariantInspected).toBe(true);
  });

  it("blocks proprietary protection-dependent manifests without EXT-X-KEY in inspector and pipeline (P0.5)", async () => {
    const origin = "https://prop.test";
    const urlPolicy = { isOriginAuthorized: (o: string) => o === origin };
    const propManifest = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      '#EXT-X-VENDOR-CIPHER:MODE="proprietary",TOKEN="redacted"',
      "#EXTINF:1.0,",
      "/seg0.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");

    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(propManifest, {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        }),
    );

    const asset: Asset = {
      id: 101,
      name: "prop.m3u8",
      category: "video",
      format: "hls",
      mediaStatus: "stream_manifest",
      size: null,
      readable: false,
      sources: ["dom"],
    };
    const base = buildBaseVideoAsset({
      asset,
      allAssets: [asset],
      tabId: 1,
      pageUrl: origin,
      origin,
      resolveSourceUrl: () => `${origin}/prop.m3u8`,
    });

    const inspected = await inspectVideoAssetManifest(base!, {
      signal: new AbortController().signal,
      urlPolicy,
    });
    expect(inspected.capabilities.canStreamDownload).toBe(false);
    expect(inspected.capabilities.canPreview).toBe(false);
    expect(inspected.capabilities.canRecordLive).toBe(false);
    expect(inspected.capabilities.canDirectDownload).toBe(false);
    expect(inspected.manifestInspection?.protectionDependentTags).toContain(
      "#EXT-X-VENDOR-CIPHER",
    );
    expect(
      deriveUserFacingDiagnosticState(inspected.evidence!, {
        manifestInspection: inspected.manifestInspection,
      }),
    ).toBe("protected_media");

    const sink = await createStreamingMediaSink({
      jobId: "prop-test",
      filename: "prop.mp4",
    });
    await expect(
      runHlsVodPipeline({
        manifestUrl: `${origin}/prop.m3u8`,
        protocol: "hls",
        pageUrl: origin,
        sink,
        urlPolicy,
      }),
    ).rejects.toMatchObject({ code: "PROTECTED_MEDIA" });
    await sink.abort();
  });

  it("handles Resource Timing 0/206/304/403/410 and MediaStream/Shadow DOM discovery honestly (P0.6 & P0.7)", () => {
    const origin = "https://timing.test";
    const dom = new JSDOM("<body></body>", { url: origin });
    class FakeMediaStream {}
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
    vi.stubGlobal("MediaStream", FakeMediaStream);
    vi.stubGlobal("PerformanceObserver", undefined);

    try {
      const v206 = document.createElement("video");
      v206.src = `${origin}/partial.mp4`;
      const v304 = document.createElement("video");
      v304.src = `${origin}/cached.mp4`;
      const v403 = document.createElement("video");
      v403.src = `${origin}/denied.mp4`;
      const vTao = document.createElement("video");
      vTao.src = "https://cdn.other.test/tao-hidden.mp4";
      const vStream = document.createElement("video");
      Object.defineProperty(vStream, "srcObject", {
        value: new FakeMediaStream(),
      });

      // Open shadow DOM video player
      const host = document.createElement("div");
      const shadow = host.attachShadow({ mode: "open" });
      const shadowVideo = document.createElement("video");
      shadowVideo.src = `${origin}/shadow-clip.mp4`;
      shadow.append(shadowVideo);

      document.body.append(v206, v304, v403, vTao, vStream, host);

      vi.spyOn(performance, "getEntriesByType").mockReturnValue([
        {
          name: `${origin}/partial.mp4`,
          entryType: "resource",
          initiatorType: "video",
          responseStatus: 206,
          decodedBodySize: 65536,
          contentType: "video/mp4",
        },
        {
          name: `${origin}/cached.mp4`,
          entryType: "resource",
          initiatorType: "video",
          responseStatus: 304,
          decodedBodySize: 512000,
          contentType: "video/mp4",
        },
        {
          name: `${origin}/denied.mp4`,
          entryType: "resource",
          initiatorType: "video",
          responseStatus: 403,
          decodedBodySize: 0,
          contentType: "text/plain",
        },
        {
          name: "https://cdn.other.test/tao-hidden.mp4",
          entryType: "resource",
          initiatorType: "video",
          responseStatus: 0,
          decodedBodySize: 0,
          contentType: "",
        },
      ] as unknown as PerformanceResourceTiming[]);

      expect(quickObserver("start", origin)).toBe(true);
      const media = parseDomSnapshot(quickMediaSnapshot(origin)).media ?? [];

      const partialItem = media.find((m) => m.url.endsWith("/partial.mp4"));
      expect(partialItem?.observedSize).toBeUndefined(); // 206 partial size is NOT total file size!

      const cachedItem = media.find((m) => m.url.endsWith("/cached.mp4"));
      expect(cachedItem?.observedSize).toBe(512000); // 304 cached decodedBodySize is advisory

      const deniedItem = media.find((m) => m.url.endsWith("/denied.mp4"));
      expect(deniedItem?.httpStatus).toBe(403);

      const taoItem = media.find((m) => m.url.endsWith("/tao-hidden.mp4"));
      expect(taoItem).toBeDefined();
      expect(taoItem?.httpStatus).toBeUndefined(); // Status 0 is NOT an error

      const shadowItem = media.find((m) => m.url.endsWith("/shadow-clip.mp4"));
      expect(shadowItem).toBeDefined();

      const streamItem = media.find((m) => m.isMediaStream === true);
      expect(streamItem).toBeDefined();
      expect(streamItem?.url).toBe("");
      expect(streamItem?.status).toBe("unresolved_stream");

      // Verify URL-less MediaStream reaches VideoAsset/MediaEvidence cleanly for UI!
      const streamAsset: Asset = {
        id: 200,
        name: "video-200",
        category: "video",
        format: "unknown",
        size: null,
        readable: false,
        mediaStatus: "unresolved_stream",
        mediaPlaybackHint: "media_stream",
        sources: ["dom"],
      };
      const bridged = buildVideoAssetsFromFrilLensAssets({
        assets: [streamAsset],
        tabId: 1,
        pageUrl: origin,
        origin,
        resolveSourceUrl: () => undefined,
        resolveElementId: () => streamItem?.elementId,
      });
      expect(bridged).toHaveLength(1);
      expect(bridged[0]?.evidence?.playback).toEqual({
        kind: "media_stream",
        confidence: "confirmed",
      });
      // MediaStream must NOT infer WebRTC transport
      expect(bridged[0]?.evidence?.transport).toEqual({
        kind: "unknown",
        confidence: "unknown",
      });
      expect(bridged[0]?.capabilities.canDirectDownload).toBe(false);
      expect(bridged[0]?.capabilities.canStreamDownload).toBe(false);
    } finally {
      quickObserver("stop", origin);
      dom.window.close();
      vi.unstubAllGlobals();
    }
  });
});

describe.skipIf(!FFMPEG_AVAILABLE)(
  "P0.9 / P0.10 / P0.11 Synthetic FFmpeg Compatibility Regression Suite",
  () => {
    let workDir: string;
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      workDir = mkdtempSync(join(tmpdir(), "frillens-compat-int-"));

      // Progressive MP4
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=2:size=320x240:rate=25",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2:sample_rate=44100",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-g",
          "25",
          "-c:a",
          "aac",
          "-b:a",
          "64k",
          "-movflags",
          "+faststart",
          join(workDir, "progressive.mp4"),
        ],
        { stdio: "ignore" },
      );

      // HLS MPEG-TS VOD
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-i",
          join(workDir, "progressive.mp4"),
          "-c",
          "copy",
          "-f",
          "hls",
          "-hls_time",
          "1",
          "-hls_playlist_type",
          "vod",
          "-hls_segment_filename",
          join(workDir, "ts_%03d.ts"),
          join(workDir, "hls_ts.m3u8"),
        ],
        { stdio: "ignore" },
      );

      // HLS fMP4 VOD with EXT-X-MAP
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-i",
          join(workDir, "progressive.mp4"),
          "-c",
          "copy",
          "-f",
          "hls",
          "-hls_time",
          "1",
          "-hls_playlist_type",
          "vod",
          "-hls_segment_type",
          "fmp4",
          "-hls_fmp4_init_filename",
          "init.mp4",
          "-hls_segment_filename",
          join(workDir, "frag_%03d.m4s"),
          join(workDir, "hls_fmp4.m3u8"),
        ],
        { stdio: "ignore" },
      );

      // DASH separate video + audio
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-i",
          join(workDir, "progressive.mp4"),
          "-map",
          "0:v:0",
          "-map",
          "0:a:0",
          "-c",
          "copy",
          "-f",
          "dash",
          "-seg_duration",
          "1",
          "-init_seg_name",
          "dash_init_$RepresentationID$.m4s",
          "-media_seg_name",
          "dash_seg_$RepresentationID$_$Number%05d$.m4s",
          join(workDir, "dash.mpd"),
        ],
        { stdio: "ignore" },
      );

      const files = new Map<string, Buffer>(
        readdirSync(workDir, { withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => [`/${e.name}`, readFileSync(join(workDir, e.name))]),
      );

      // Scenario B: Standard HLS served as application/octet-stream
      // Scenario C: HLS manifest served at .mp4 extension + MPEG-TS segments with .jpg extension + harmless unknown tag
      const tsSegNames = [...files.keys()]
        .filter((k) => k.startsWith("/ts_") && k.endsWith(".ts"))
        .sort();
      const jpgSegPlaylist = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        "#EXT-X-CUSTOM-FIXTURE:mode=misleading-ext",
        ...tsSegNames.flatMap((_, idx) => [
          "#EXTINF:1.0,",
          `/seg_img_${idx}.jpg`,
        ]),
        "#EXT-X-ENDLIST",
      ].join("\n");

      // Scenario L: fMP4 playlist missing #EXT-X-MAP
      const fmp4NoInitPlaylist = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:2",
        "#EXTINF:1.0,",
        "/frag_000.m4s",
        "#EXT-X-ENDLIST",
      ].join("\n");

      // Scenario M: HLS playlist pointing to WebM/non-TS unsupported segment
      const unsupportedSegPlaylist = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:2",
        "#EXTINF:1.0,",
        "/unsupported_seg.bin",
        "#EXT-X-ENDLIST",
      ].join("\n");

      const webmBytes = readFileSync(
        join(process.cwd(), "scripts/fixtures/fixture.webm"),
      );

      server = createServer((req, res) => {
        const pathname = (req.url ?? "/").split("?")[0] ?? "/";

        if (pathname === "/generic-mime.m3u8") {
          const body = files.get("/hls_ts.m3u8")!;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(body.byteLength),
          });
          res.end(body);
          return;
        }
        if (pathname === "/misleading-manifest.mp4") {
          const body = Buffer.from(jpgSegPlaylist, "utf8");
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(body.byteLength),
          });
          res.end(body);
          return;
        }
        if (pathname.startsWith("/seg_img_") && pathname.endsWith(".jpg")) {
          const idx = Number.parseInt(
            pathname.slice("/seg_img_".length, -".jpg".length),
            10,
          );
          const key = tsSegNames[idx];
          const body = key ? files.get(key) : undefined;
          if (body) {
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(body.byteLength),
            });
            res.end(body);
            return;
          }
        }
        if (pathname === "/fmp4-no-init.m3u8") {
          const body = Buffer.from(fmp4NoInitPlaylist, "utf8");
          res.writeHead(200, {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Content-Length": String(body.byteLength),
          });
          res.end(body);
          return;
        }
        if (pathname === "/unsupported-seg.m3u8") {
          const body = Buffer.from(unsupportedSegPlaylist, "utf8");
          res.writeHead(200, {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Content-Length": String(body.byteLength),
          });
          res.end(body);
          return;
        }
        if (pathname === "/unsupported_seg.bin") {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(webmBytes.byteLength),
          });
          res.end(webmBytes);
          return;
        }

        const data = files.get(pathname);
        if (!data) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        const range = req.headers.range;
        if (range) {
          const match = /bytes=(\d+)-(\d*)/.exec(range);
          if (match) {
            const start = Number.parseInt(match[1] ?? "0", 10);
            const end = match[2]
              ? Math.min(data.byteLength - 1, Number.parseInt(match[2], 10))
              : data.byteLength - 1;
            const slice = data.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "application/octet-stream",
              "Content-Range": `bytes ${start}-${end}/${data.byteLength}`,
              "Content-Length": String(slice.byteLength),
            });
            res.end(slice);
            return;
          }
        }
        res.writeHead(200, {
          "Content-Type": pathname.endsWith(".m3u8")
            ? "application/vnd.apple.mpegurl"
            : pathname.endsWith(".mpd")
              ? "application/dash+xml"
              : "video/mp4",
          "Content-Length": String(data.byteLength),
        });
        res.end(data);
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("server failed");
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(() => {
      server?.close();
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    });

    it("distinguishes progressive MP4, fMP4 init segment, fMP4 media fragment, and MPEG-TS segment by real bytes", () => {
      const progBytes = readFileSync(join(workDir, "progressive.mp4"));
      const initBytes = readFileSync(join(workDir, "init.mp4"));
      const fragBytes = readFileSync(join(workDir, "frag_000.m4s"));
      const tsBytes = readFileSync(join(workDir, "ts_000.ts"));

      // Progressive MP4 -> standalone progressive_media
      const progRes = classifyMediaSourceEvidence({
        url: `${baseUrl}/progressive.mp4`,
        headerBytes: progBytes,
        totalLength: progBytes.byteLength,
      });
      expect(progRes.kind).toBe("progressive");
      expect(progRes.container).toBe("mp4");
      expect(progRes.isSegment).toBe(false);
      expect(progRes.mediaRole).toBe("progressive_media");

      // fMP4 init segment -> init_segment (NEVER standalone progressive video!)
      const initRes = classifyMediaSourceEvidence({
        url: `${baseUrl}/init.mp4`,
        contentType: "video/mp4",
        headerBytes: initBytes,
        totalLength: initBytes.byteLength,
      });
      expect(initRes.isSegment).toBe(true);
      expect(initRes.isInitSegment).toBe(true);
      expect(initRes.mediaRole).toBe("init_segment");
      expect(initRes.kind).toBe("unresolved_stream");

      // fMP4 media fragment -> media_segment (NEVER standalone progressive video!)
      const fragRes = classifyMediaSourceEvidence({
        url: `${baseUrl}/frag_000.m4s`,
        contentType: "video/mp4",
        headerBytes: fragBytes,
        totalLength: fragBytes.byteLength,
      });
      expect(fragRes.isSegment).toBe(true);
      expect(fragRes.mediaRole).toBe("media_segment");
      expect(fragRes.kind).toBe("unresolved_stream");

      // MPEG-TS segment with .jpg filename -> validated TS media_segment
      const tsRes = classifyMediaSourceEvidence({
        url: `${baseUrl}/seg_img_0.jpg`,
        contentType: "application/octet-stream",
        headerBytes: tsBytes,
        totalLength: tsBytes.byteLength,
      });
      expect(tsRes.container).toBe("ts");
      expect(tsRes.isSegment).toBe(true);
      expect(tsRes.mediaRole).toBe("media_segment");
      expect(inspectStreamingSegmentBytes(tsBytes).kind).toBe("ts");
    });

    it("rejects initialization changes that alter fragment defaults", () => {
      const original = readFileSync(join(workDir, "init.mp4"));
      const changed = Buffer.from(original);
      const trex = changed.indexOf("trex");
      expect(trex).toBeGreaterThan(0);
      // Change default_sample_duration in the synthetic fixture's trex box.
      changed.writeUInt32BE(changed.readUInt32BE(trex + 16) + 1, trex + 16);
      expect(areFmp4InitSegmentsCompatible(original, original).compatible).toBe(
        true,
      );
      expect(areFmp4InitSegmentsCompatible(original, changed)).toMatchObject({
        compatible: false,
        reason: "init_fragment_defaults_changed",
      });
    });

    it("resolves & transmuxes HLS served as octet-stream with .mp4 manifest name and .jpg TS segments (Scenarios B & C)", async () => {
      const urlPolicy = { allowLocalhost: true };

      // 1. Prefix-resolve /misleading-manifest.mp4 (served as application/octet-stream) -> HLS!
      const asset: Asset = {
        id: 301,
        name: "misleading-manifest.mp4",
        category: "video",
        format: "mp4",
        observedMime: "application/octet-stream",
        size: null,
        readable: true,
        sources: ["dom"],
      };
      const base = buildBaseVideoAsset({
        asset,
        allAssets: [asset],
        tabId: 1,
        pageUrl: baseUrl,
        origin: baseUrl,
        resolveSourceUrl: () => `${baseUrl}/misleading-manifest.mp4`,
      });
      const resolved = await inspectVideoAssetManifest(base!, {
        signal: new AbortController().signal,
        urlPolicy,
        allowPrefixResolution: true,
      });
      expect(resolved.protocol).toBe("hls");
      expect(resolved.capabilities.canStreamDownload).toBe(true);
      expect(resolved.manifestInspection?.advisorySegmentFormat).toBe(
        "unknown",
      );
      expect(resolved.manifestInspection?.harmlessUnknownTags).toContain(
        "#EXT-X-CUSTOM-FIXTURE",
      );

      // 2. Run actual HLS VOD pipeline -> detects TS from real bytes on .jpg segments -> FFmpeg/ffprobe verify!
      const sink = await createStreamingMediaSink({
        jobId: "compat-misleading-hls",
        filename: "misleading.mp4",
      });
      const result = await runHlsVodPipeline({
        manifestUrl: `${baseUrl}/misleading-manifest.mp4`,
        protocol: "hls",
        pageUrl: baseUrl,
        sink,
        urlPolicy,
      });
      expect(result.bytesWritten).toBeGreaterThan(0);
      const blob = await sink.commit(result.mimeType);
      expect(blob).not.toBeNull();

      const outPath = join(workDir, "out_misleading_hls.mp4");
      writeFileSync(outPath, new Uint8Array(await blob!.arrayBuffer()));
      const probe = ffprobeAndDecode(outPath);
      expect(probe.formatName).toContain("mp4");
      expect(probe.streams.some((s) => s.codecType === "video")).toBe(true);
      expect(probe.streams.some((s) => s.codecType === "audio")).toBe(true);
      expect(probe.duration).toBeGreaterThan(1.5);
    });

    it("rejects fMP4 HLS missing EXT-X-MAP (Scenario L) and unsupported container segments (Scenario M)", async () => {
      const urlPolicy = { allowLocalhost: true };

      // Scenario L: Missing initialization segment
      const sinkL = await createStreamingMediaSink({
        jobId: "compat-missing-init",
        filename: "noinit.mp4",
      });
      await expect(
        runHlsVodPipeline({
          manifestUrl: `${baseUrl}/fmp4-no-init.m3u8`,
          protocol: "hls",
          pageUrl: baseUrl,
          sink: sinkL,
          urlPolicy,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_MEDIA",
        detail: "missing_hls_video_init",
      });
      await sinkL.abort();

      // Scenario M: WebM bytes inside HLS segment
      const sinkM = await createStreamingMediaSink({
        jobId: "compat-unsupported-seg",
        filename: "unsup.mp4",
      });
      await expect(
        runHlsVodPipeline({
          manifestUrl: `${baseUrl}/unsupported-seg.m3u8`,
          protocol: "hls",
          pageUrl: baseUrl,
          sink: sinkM,
          urlPolicy,
        }),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_CONTAINER" });
      await sinkM.abort();

      // Standalone init segment selected via prefix resolver -> UNSUPPORTED_CONTAINER
      await expect(
        resolveObservedCandidatePrefix(`${baseUrl}/init.mp4`, {
          pageUrl: baseUrl,
          urlPolicy,
        }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_CONTAINER",
        detail: "init_segment_not_standalone",
      });
    });

    it("handles cancellation + subsequent retry (Scenario S) and memory-budget exhaustion + recovery (Scenario T)", async () => {
      const urlPolicy = { allowLocalhost: true };

      // Scenario S: Cancel in-flight download then retry cleanly via VideoDownloadManager
      let savedBlob: Blob | null = null;
      const manager = new VideoDownloadManager({
        urlPolicy,
        persistToSession: false,
        saveBlob: async (blob) => {
          savedBlob = blob;
          return 1;
        },
      });
      const hlsVideo: VideoAsset = {
        id: "hls-cancel-retry",
        tabId: 1,
        pageUrl: baseUrl,
        filename: "stream.mp4",
        sourceUrl: `${baseUrl}/generic-mime.m3u8`,
        manifestUrl: `${baseUrl}/generic-mime.m3u8`,
        protocol: "hls",
        container: "hls",
        variants: [],
        audioTracks: [],
        subtitleTracks: [],
        metadata: { container: "hls", validationScope: "manifest" },
        protectionStatus: "none",
        validationStatus: "validated",
        thumbnailStatus: "idle",
        capabilities: {
          canDiscover: true,
          canInspectMetadata: true,
          canPreview: true,
          canDirectDownload: false,
          canStreamDownload: true,
          canMux: true,
          canExtractAudio: true,
          canExtractFrames: true,
          canRecordLive: false,
          canTranscode: false,
        },
        linkedAssetIds: [],
        observedSegmentCount: 0,
        discoveredAt: Date.now(),
        updatedAt: Date.now(),
      };

      const firstJob = manager.enqueue(hlsVideo);
      manager.cancel(firstJob.id);
      expect(manager.getJob(firstJob.id)?.status).toBe("cancelled");

      const retryJob = manager.retry(firstJob.id, hlsVideo);
      expect(retryJob).not.toBeNull();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("retry timeout")),
          15000,
        );
        const unsub = manager.subscribe((jobs) => {
          const current = jobs.find((j) => j.id === retryJob!.id);
          if (current?.status === "completed") {
            clearTimeout(timer);
            unsub();
            resolve();
          } else if (current?.status === "failed") {
            clearTimeout(timer);
            unsub();
            reject(new Error(`retry failed: ${current.error?.code}`));
          }
        });
      });
      expect(savedBlob).not.toBeNull();
      const outPath = join(workDir, "out_retry.mp4");
      writeFileSync(outPath, new Uint8Array(await savedBlob!.arrayBuffer()));
      const probe = ffprobeAndDecode(outPath);
      expect(probe.formatName).toContain("mp4");
      expect(probe.streams.some((s) => s.codecType === "video")).toBe(true);
      manager.dispose();

      // Scenario T: Memory-budget exhaustion followed by full recovery on normal budget
      await expect(
        fetchSegmentsOrdered(
          [
            {
              index: 0,
              url: `${baseUrl}/ts_000.ts`,
              duration: 1,
              sequenceNumber: 0,
            },
          ],
          async () => {},
          {
            maxSegmentBytes: 64,
            maxInFlightBytes: 64,
            urlPolicy,
          },
        ),
      ).rejects.toMatchObject({
        code: "STORAGE_QUOTA_EXCEEDED",
        messageKey: "videoErrorBudgetExceeded",
      });

      // Subsequent DASH download succeeds with zero leaked reservation capacity
      const dashSink = await createStreamingMediaSink({
        jobId: "compat-dash-recovery",
        filename: "dash.mp4",
      });
      const dashRes = await runDashVodPipeline({
        manifestUrl: `${baseUrl}/dash.mpd`,
        protocol: "dash",
        pageUrl: baseUrl,
        sink: dashSink,
        urlPolicy,
      });
      expect(dashRes.bytesWritten).toBeGreaterThan(0);
      const dashBlob = await dashSink.commit(dashRes.mimeType);
      const dashPath = join(workDir, "out_dash_recovery.mp4");
      writeFileSync(dashPath, new Uint8Array(await dashBlob!.arrayBuffer()));
      const dashProbe = ffprobeAndDecode(dashPath);
      expect(dashProbe.formatName).toContain("mp4");
      expect(dashProbe.streams.some((s) => s.codecType === "video")).toBe(true);
      expect(dashProbe.streams.some((s) => s.codecType === "audio")).toBe(true);
    });
  },
);
