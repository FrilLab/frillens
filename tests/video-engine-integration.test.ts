import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, get, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VideoDownloadManager } from "../lib/video/download/download-manager";
import { LiveStreamRecorder } from "../lib/video/download/live-recorder";
import { computeMediaCapabilities } from "../lib/video/inspection/format-detector";
import { inspectProgressiveVideoMetadata } from "../lib/video/inspection/video-metadata";
import {
  runDashVodPipeline,
  runHlsVodPipeline,
} from "../lib/video/processing/stream-pipeline";
import { createStreamingMediaSink } from "../lib/video/storage/streaming-file-writer";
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

interface ProbeSummary {
  formatName: string;
  duration: number;
  streams: Array<{
    codecType: string;
    codecName: string;
    width?: number;
    height?: number;
  }>;
}

function ffprobeFile(filePath: string): ProbeSummary {
  // Also run a full decode check with ffmpeg to guarantee zero frame/container corruption.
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
const REQUIRE_FFMPEG = process.env.FRILLENS_REQUIRE_FFMPEG === "1";

if (REQUIRE_FFMPEG && !FFMPEG_AVAILABLE) {
  throw new Error(
    "FRILLENS_REQUIRE_FFMPEG=1 is set, but ffmpeg and/or ffprobe are not available in PATH.",
  );
}

describe.skipIf(!FFMPEG_AVAILABLE)(
  "Video Engine Integration (FFmpeg fixtures + ffprobe output validation)",
  () => {
    let workDir: string;
    let server: Server;
    let baseUrl: string;
    let livePollCount = 0;

    beforeAll(async () => {
      workDir = mkdtempSync(join(tmpdir(), "frillens-video-int-"));

      // 1. Progressive MP4 with moov at the end (no faststart)
      execFileSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=3:size=320x180:rate=25",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=3",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-g",
          "25",
          "-keyint_min",
          "25",
          "-sc_threshold",
          "0",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "64k",
          join(workDir, "progressive.mp4"),
        ],
        { stdio: "ignore" },
      );

      // 2. HLS MPEG-TS VOD (H.264 + AAC, 3 segments)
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
          join(workDir, "hls_ts_%03d.ts"),
          join(workDir, "hls_ts.m3u8"),
        ],
        { stdio: "ignore" },
      );

      // 3. HLS fMP4 / CMAF VOD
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
          "hls_init.mp4",
          "-hls_segment_filename",
          join(workDir, "hls_fmp4_%03d.m4s"),
          join(workDir, "hls_fmp4.m3u8"),
        ],
        { stdio: "ignore" },
      );

      // 4. DASH separate video + audio fMP4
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
          "dash_chunk_$RepresentationID$_$Number%05d$.m4s",
          join(workDir, "dash.mpd"),
        ],
        { stdio: "ignore" },
      );

      // 5. Encrypted HLS manifest (for rejection testing)
      writeFileSync(
        join(workDir, "encrypted.m3u8"),
        `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin"
#EXTINF:1.0,
hls_ts_000.ts
#EXT-X-ENDLIST\n`,
      );

      // Snapshot only generated fixtures before accepting HTTP requests.
      // Request paths are lookup keys, never filesystem paths.
      const fixtures = new Map<string, Buffer>(
        readdirSync(workDir, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map(
            (entry) =>
              [
                `/${entry.name}`,
                readFileSync(join(workDir, entry.name)),
              ] as const,
          ),
      );

      // Local HTTP fixture server supporting Range + simulated no-range endpoint + live HLS
      server = createServer((req, res) => {
        const reqPath = (req.url ?? "/").split("?")[0] ?? "/";

        if (reqPath === "/live.m3u8") {
          livePollCount++;
          const body =
            livePollCount === 1
              ? `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1.0,\nhls_ts_000.ts\n`
              : `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:1.0,\nhls_ts_001.ts\n#EXT-X-ENDLIST\n`;
          res.writeHead(200, {
            "Content-Type": "application/vnd.apple.mpegurl",
          });
          res.end(body);
          return;
        }

        const ignoreRange = reqPath === "/no-range.mp4";
        const fileName = ignoreRange ? "/progressive.mp4" : reqPath;
        const data = fixtures.get(fileName);
        if (!data) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        try {
          if (req.method === "HEAD") {
            res.writeHead(200, {
              "Content-Type": fileName.endsWith(".mp4")
                ? "video/mp4"
                : "application/octet-stream",
              "Content-Length": String(data.byteLength),
              ...(ignoreRange ? {} : { "Accept-Ranges": "bytes" }),
            });
            res.end();
            return;
          }
          const rangeHeader = req.headers.range;
          if (rangeHeader && !ignoreRange) {
            const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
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
            "Content-Type": fileName.endsWith(".m3u8")
              ? "application/vnd.apple.mpegurl"
              : fileName.endsWith(".mpd")
                ? "application/dash+xml"
                : "video/mp4",
            "Content-Length": String(data.byteLength),
          });
          res.end(data);
        } catch {
          res.writeHead(404);
          res.end("not found");
        }
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("server failed");
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    });

    it("serves only exact preloaded fixture routes", async () => {
      for (const path of [
        "/nested/../progressive.mp4",
        "//progressive.mp4",
        "/missing.mp4",
      ]) {
        const status = await new Promise<number | undefined>(
          (resolve, reject) => {
            get(baseUrl, { path }, (response) => {
              response.resume();
              response.once("end", () => resolve(response.statusCode));
              response.once("error", reject);
            }).once("error", reject);
          },
        );
        expect(status).toBe(404);
      }
      const response = await fetch(`${baseUrl}/progressive.mp4`, {
        method: "HEAD",
      });
      expect(response.status).toBe(200);
    });

    it("inspects progressive MP4 metadata via Range probes without full download", async () => {
      const meta = await inspectProgressiveVideoMetadata(
        `${baseUrl}/progressive.mp4`,
        undefined,
        { allowLocalhost: true },
      );
      expect(meta.container).toBe("mp4");
      expect(meta.width).toBe(320);
      expect(meta.height).toBe(180);
      expect(meta.duration).toBeGreaterThan(2.5);
      expect(meta.trackCount).toBe(2);
    });

    it("handles servers that ignore Range requests safely", async () => {
      const meta = await inspectProgressiveVideoMetadata(
        `${baseUrl}/no-range.mp4`,
        undefined,
        { allowLocalhost: true },
      );
      expect(meta.container).toBe("mp4");
      expect(meta.fileSize).toBeGreaterThan(0);
    });

    it("remuxes HLS MPEG-TS VOD into a valid ffprobe-verified MP4 with video + audio", async () => {
      const sink = await createStreamingMediaSink({
        jobId: "int-hls-ts",
        filename: "hls-ts.mp4",
      });
      const result = await runHlsVodPipeline({
        manifestUrl: `${baseUrl}/hls_ts.m3u8`,
        protocol: "hls",
        sink,
        urlPolicy: { allowLocalhost: true },
      });
      expect(result.segmentsProcessed).toBeGreaterThanOrEqual(2);
      const blob = await sink.commit(result.mimeType);
      if (!blob) throw new Error("expected blob");
      const outPath = join(workDir, "out-hls-ts.mp4");
      writeFileSync(outPath, new Uint8Array(await blob.arrayBuffer()));

      const probe = ffprobeFile(outPath);
      expect(probe.formatName).toContain("mp4");
      expect(probe.duration).toBeGreaterThan(2.0);
      const videoStream = probe.streams.find((s) => s.codecType === "video");
      const audioStream = probe.streams.find((s) => s.codecType === "audio");
      expect(videoStream?.codecName).toBe("h264");
      expect(videoStream?.width).toBe(320);
      expect(videoStream?.height).toBe(180);
      expect(audioStream?.codecName).toBe("aac");
    });

    it("remuxes HLS fMP4/CMAF VOD into a valid ffprobe-verified MP4", async () => {
      const sink = await createStreamingMediaSink({
        jobId: "int-hls-fmp4",
        filename: "hls-fmp4.mp4",
      });
      const result = await runHlsVodPipeline({
        manifestUrl: `${baseUrl}/hls_fmp4.m3u8`,
        protocol: "hls",
        sink,
        urlPolicy: { allowLocalhost: true },
      });
      const blob = await sink.commit(result.mimeType);
      if (!blob) throw new Error("expected blob");
      const outPath = join(workDir, "out-hls-fmp4.mp4");
      writeFileSync(outPath, new Uint8Array(await blob.arrayBuffer()));

      const probe = ffprobeFile(outPath);
      expect(probe.formatName).toContain("mp4");
      expect(probe.duration).toBeGreaterThan(2.0);
      expect(probe.streams.some((s) => s.codecType === "video")).toBe(true);
      expect(probe.streams.some((s) => s.codecType === "audio")).toBe(true);
    });

    it("cancels before the direct-file commit but not during irreversible close", async () => {
      for (const cancelBeforeCommit of [true, false]) {
        const asset: VideoAsset = {
          id: "commit-test",
          tabId: 1,
          filename: "commit.mp4",
          manifestUrl: `${baseUrl}/hls_ts.m3u8`,
          protocol: "hls",
          container: "hls",
          variants: [],
          audioTracks: [],
          subtitleTracks: [],
          metadata: {},
          protectionStatus: "none",
          validationStatus: "unknown",
          thumbnailStatus: "fallback",
          capabilities: computeMediaCapabilities({
            protocol: "hls",
            container: "hls",
            protectionStatus: "none",
          }),
          linkedAssetIds: [],
          observedSegmentCount: 0,
          discoveredAt: Date.now(),
          updatedAt: Date.now(),
        };
        let closed = false;
        let aborted = false;
        const manager = new VideoDownloadManager({
          persistToSession: false,
          urlPolicy: { allowLocalhost: true },
        });
        let releaseClose: () => void = () => {};
        const closeGate = new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
        let closeStarted = false;
        const file = {
          createWritable: async () => ({
            write: async () => {},
            close: async () => {
              closeStarted = true;
              await closeGate;
              closed = true;
            },
            abort: async () => {
              aborted = true;
            },
          }),
        } as unknown as FileSystemFileHandle;
        const unsubscribe = manager.subscribe((jobs) => {
          const job = jobs[0];
          if (
            cancelBeforeCommit &&
            job?.status === "saving" &&
            job.cancellable !== false
          ) {
            manager.cancel(job.id);
          }
        });
        try {
          const job = manager.enqueue(asset, {}, file);
          if (cancelBeforeCommit) {
            await expect.poll(() => aborted, { timeout: 10_000 }).toBe(true);
            expect(manager.getJob(job.id)?.status).toBe("cancelled");
            expect(closeStarted).toBe(false);
          } else {
            await expect
              .poll(() => closeStarted, { timeout: 10_000 })
              .toBe(true);
            expect(manager.getJob(job.id)?.cancellable).toBe(false);
            manager.cancel(job.id);
            expect(manager.getJob(job.id)?.status).toBe("saving");
            releaseClose();
            await expect
              .poll(() => manager.getJob(job.id)?.status)
              .toBe("completed");
            expect(closed).toBe(true);
            expect(aborted).toBe(false);
          }
        } finally {
          releaseClose();
          unsubscribe();
          manager.dispose();
        }
      }
    });

    it("rejects mixed fMP4 track-only requests rather than mislabeling output", async () => {
      for (const options of [{ audioOnly: true }, { videoOnly: true }]) {
        const sink = await createStreamingMediaSink({
          jobId: "int-hls-fmp4-track-only",
          filename: "track.mp4",
        });
        try {
          await expect(
            runHlsVodPipeline({
              manifestUrl: `${baseUrl}/hls_fmp4.m3u8`,
              protocol: "hls",
              sink,
              urlPolicy: { allowLocalhost: true },
              ...options,
            }),
          ).rejects.toMatchObject({ code: "UNSUPPORTED_CONTAINER" });
          expect(sink.getBytesWritten()).toBe(0);
        } finally {
          await sink.abort();
        }
      }
    });

    it("writes only the requested DASH track", async () => {
      for (const audioOnly of [true, false]) {
        const sink = await createStreamingMediaSink({
          jobId: `int-dash-track-${audioOnly}`,
          filename: "track.mp4",
        });
        try {
          const result = await runDashVodPipeline({
            manifestUrl: `${baseUrl}/dash.mpd`,
            protocol: "dash",
            sink,
            urlPolicy: { allowLocalhost: true },
            audioOnly,
            videoOnly: !audioOnly,
          });
          const blob = await sink.commit(result.mimeType);
          if (!blob) throw new Error("expected blob");
          const outPath = join(workDir, `track.${result.extension}`);
          writeFileSync(outPath, new Uint8Array(await blob.arrayBuffer()));
          expect(ffprobeFile(outPath).streams.map((s) => s.codecType)).toEqual([
            audioOnly ? "audio" : "video",
          ]);
        } finally {
          await sink.cleanup?.();
        }
      }
    });

    it("muxes DASH separate video + audio tracks into one playable ffprobe-verified MP4", async () => {
      const sink = await createStreamingMediaSink({
        jobId: "int-dash-av",
        filename: "dash-muxed.mp4",
      });
      const result = await runDashVodPipeline({
        manifestUrl: `${baseUrl}/dash.mpd`,
        protocol: "dash",
        sink,
        urlPolicy: { allowLocalhost: true },
      });
      const blob = await sink.commit(result.mimeType);
      if (!blob) throw new Error("expected blob");
      const outPath = join(workDir, "out-dash-muxed.mp4");
      writeFileSync(outPath, new Uint8Array(await blob.arrayBuffer()));

      const probe = ffprobeFile(outPath);
      expect(probe.formatName).toContain("mp4");
      expect(probe.duration).toBeGreaterThan(2.0);
      const videoStream = probe.streams.find((s) => s.codecType === "video");
      const audioStream = probe.streams.find((s) => s.codecType === "audio");
      expect(videoStream?.codecName).toBe("h264");
      expect(videoStream?.width).toBe(320);
      expect(videoStream?.height).toBe(180);
      expect(audioStream?.codecName).toBe("aac");
    });

    it("rejects encrypted HLS streams before downloading segments", async () => {
      const sink = await createStreamingMediaSink({
        jobId: "int-enc",
        filename: "enc.mp4",
      });
      await expect(
        runHlsVodPipeline({
          manifestUrl: `${baseUrl}/encrypted.m3u8`,
          protocol: "hls",
          sink,
          urlPolicy: { allowLocalhost: true },
        }),
      ).rejects.toMatchObject({ code: "PROTECTED_MEDIA" });
      await sink.abort();
    });

    it("records a live HLS stream incrementally and finalizes a valid MP4", async () => {
      livePollCount = 0;
      const liveAsset: VideoAsset = {
        id: "vid-live",
        tabId: 1,
        filename: "live.mp4",
        manifestUrl: `${baseUrl}/live.m3u8`,
        protocol: "hls",
        container: "hls",
        isLive: true,
        variants: [],
        audioTracks: [],
        subtitleTracks: [],
        metadata: { isLive: true },
        protectionStatus: "none",
        validationStatus: "unknown",
        thumbnailStatus: "fallback",
        capabilities: {
          canDiscover: true,
          canInspectMetadata: true,
          canPreview: true,
          canDirectDownload: false,
          canStreamDownload: false,
          canMux: true,
          canExtractAudio: true,
          canExtractFrames: true,
          canRecordLive: true,
          canTranscode: false,
        },
        linkedAssetIds: [],
        observedSegmentCount: 0,
        discoveredAt: Date.now(),
        updatedAt: Date.now(),
      };

      const recorder = new LiveStreamRecorder(liveAsset, {
        urlPolicy: { allowLocalhost: true },
      });
      const blob = await recorder.start(`${baseUrl}/live.m3u8`);
      expect(recorder.getState().status).toBe("completed");
      expect(recorder.getState().segmentCount).toBe(2);
      if (!blob) throw new Error("expected blob");

      const outPath = join(workDir, "out-live.mp4");
      writeFileSync(outPath, new Uint8Array(await blob.arrayBuffer()));
      const probe = ffprobeFile(outPath);
      expect(probe.formatName).toContain("mp4");
      expect(probe.streams.some((s) => s.codecType === "video")).toBe(true);

      for (const beforeCommit of [true, false]) {
        livePollCount = 0;
        let closed = false;
        let aborted = false;
        let recording: LiveStreamRecorder;
        const file = {
          createWritable: async () => ({
            write: async () => {},
            close: async () => {
              recording.abort();
              closed = true;
            },
            abort: async () => {
              aborted = true;
            },
          }),
        } as unknown as FileSystemFileHandle;
        recording = new LiveStreamRecorder(liveAsset, {
          urlPolicy: { allowLocalhost: true },
          fileHandle: file,
          onStateChange: (state) => {
            if (beforeCommit && state.status === "finalizing") {
              recording.abort();
            }
          },
        });
        await recording.start(`${baseUrl}/live.m3u8`);
        expect(recording.getState().status).toBe(
          beforeCommit ? "cancelled" : "completed",
        );
        expect(closed).toBe(!beforeCommit);
        expect(aborted).toBe(beforeCommit);
      }
    });
  },
);
