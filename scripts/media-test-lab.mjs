import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Deterministic local Media Test Lab for FrilLens.
 *
 * Generates synthetic FFmpeg media assets and serves them over dual loopback
 * HTTP origins (primary + cross-origin) to validate progressive media,
 * HLS/DASH adaptive streaming, playback environments (Native, Blob, MSE,
 * MediaStream, cooperative Hybrid), embedded frames, and negative security
 * scenarios without any external network traffic or unauthorized media.
 */

export function hasFfmpegToolchain() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function ffprobeFile(filePath) {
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
  const parsed = JSON.parse(raw);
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

function runFfmpeg(args) {
  execFileSync("ffmpeg", ["-y", ...args], { stdio: "pipe" });
}

export function buildMediaLabFixtures() {
  const workDir = mkdtempSync(join(tmpdir(), "frillens-media-lab-"));
  const hlsLowDir = join(workDir, "hls-low");
  const hlsHighDir = join(workDir, "hls-high");
  const hlsFmp4Dir = join(workDir, "hls-fmp4");
  const dashDir = join(workDir, "dash");
  execFileSync("mkdir", ["-p", hlsLowDir, hlsHighDir, hlsFmp4Dir, dashDir]);

  const mp4Path = join(workDir, "progressive.mp4");
  const videoOnlyPath = join(workDir, "video-only.mp4");
  const audioOnlyPath = join(workDir, "audio-only.m4a");
  const wavPath = join(workDir, "audio-only.wav");

  // 1. Progressive MP4 (H.264 + AAC)
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=44100",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-g", "25",
    "-c:a", "aac", "-b:a", "64k",
    "-movflags", "+faststart",
    mp4Path,
  ]);

  // 2. Video-only MP4
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=25",
    "-an",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-g", "25",
    "-movflags", "+faststart",
    videoOnlyPath,
  ]);

  // 3. Audio-only M4A & WAV
  runFfmpeg([
    "-f", "lavfi", "-i", "sine=frequency=520:duration=2:sample_rate=44100",
    "-c:a", "aac", "-b:a", "64k",
    audioOnlyPath,
  ]);
  runFfmpeg([
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=22050",
    "-c:a", "pcm_s16le",
    wavPath,
  ]);

  // 4. HLS VOD (2 variants)
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc=duration=2:size=160x120:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=44100",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-g", "25",
    "-c:a", "aac", "-b:a", "64k",
    "-hls_time", "1", "-hls_list_size", "0",
    "-hls_segment_filename", join(hlsLowDir, "seg_%03d.ts"),
    join(hlsLowDir, "index.m3u8"),
  ]);
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=660:duration=2:sample_rate=44100",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-g", "25",
    "-c:a", "aac", "-b:a", "96k",
    "-hls_time", "1", "-hls_list_size", "0",
    "-hls_segment_filename", join(hlsHighDir, "seg_%03d.ts"),
    join(hlsHighDir, "index.m3u8"),
  ]);

  // 4b. HLS fMP4 VOD with valid EXT-X-MAP init segment
  runFfmpeg([
    "-i", mp4Path,
    "-c", "copy",
    "-f", "hls",
    "-hls_time", "1",
    "-hls_playlist_type", "vod",
    "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", "init.mp4",
    "-hls_segment_filename", join(hlsFmp4Dir, "frag_%03d.m4s"),
    join(hlsFmp4Dir, "index.m3u8"),
  ]);

  // 5. DASH fMP4 VOD (separate video + audio)
  runFfmpeg([
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=25",
    "-f", "lavfi", "-i", "sine=frequency=520:duration=2:sample_rate=44100",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline", "-g", "25",
    "-c:a", "aac", "-b:a", "64k",
    "-f", "dash", "-seg_duration", "1", "-use_template", "1", "-use_timeline", "0",
    "-init_seg_name", "init-$RepresentationID$.m4s",
    "-media_seg_name", "chunk-$RepresentationID$-$Number%05d$.m4s",
    join(dashDir, "manifest.mpd"),
  ]);

  const mp4Bytes = readFileSync(mp4Path);
  const videoOnlyBytes = readFileSync(videoOnlyPath);
  const audioOnlyBytes = readFileSync(audioOnlyPath);
  const wavBytes = readFileSync(wavPath);
  const webmBytes = readFileSync(join(process.cwd(), "scripts/fixtures/fixture.webm"));

  const routes = new Map();
  const addDir = (dir, prefix) => {
    for (const file of readdirSync(dir)) {
      const content = readFileSync(join(dir, file));
      const mime = file.endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl"
        : file.endsWith(".mpd")
          ? "application/dash+xml"
          : file.endsWith(".ts")
            ? "video/mp2t"
            : "video/mp4";
      routes.set(`${prefix}/${file}`, { status: 200, content, mime });
    }
  };
  addDir(hlsLowDir, "/hls/low");
  addDir(hlsHighDir, "/hls/high");
  addDir(hlsFmp4Dir, "/hls/fmp4");
  addDir(dashDir, "/dash");

  // Progressive routes
  routes.set("/media/progressive.mp4", { status: 200, content: mp4Bytes, mime: "video/mp4" });
  routes.set("/media/progressive.webm", { status: 200, content: webmBytes, mime: "video/webm" });
  routes.set("/media/video-only.mp4", { status: 200, content: videoOnlyBytes, mime: "video/mp4" });
  routes.set("/media/audio-only.m4a", { status: 200, content: audioOnlyBytes, mime: "audio/mp4" });
  routes.set("/media/audio-only.wav", { status: 200, content: wavBytes, mime: "audio/wav" });
  routes.set("/media/extensionless-mp4", { status: 200, content: mp4Bytes, mime: "video/mp4" });
  routes.set("/media/opaque-mp4", { status: 200, content: mp4Bytes, mime: "application/octet-stream" });

  // Adaptive manifests (standard + extensionless)
  const masterPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=160x120,CODECS="avc1.42e01e,mp4a.40.2"',
    "/hls/low/index.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.42e01e,mp4a.40.2"',
    "/hls/high/index.m3u8",
  ].join("\n");
  routes.set("/hls/master.m3u8", { status: 200, content: Buffer.from(masterPlaylist), mime: "application/vnd.apple.mpegurl" });
  routes.set("/hls/opaque-master", { status: 200, content: Buffer.from(masterPlaylist), mime: "application/vnd.apple.mpegurl" });
  // Scenario B: Standard HLS served as generic application/octet-stream
  routes.set("/hls/generic-mime.m3u8", {
    status: 200,
    content: Buffer.from(masterPlaylist),
    mime: "application/octet-stream",
  });
  // Scenario C: Standard HLS manifest with misleading .mp4 extension + .jpg MPEG-TS segments + harmless unknown tag
  const hlsLowSegs = readdirSync(hlsLowDir)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  const misleadingSegPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-CUSTOM-FIXTURE:mode=harmless",
    ...hlsLowSegs.flatMap((file, idx) => {
      routes.set(`/hls/misleading/frame_${idx}.jpg`, {
        status: 200,
        content: readFileSync(join(hlsLowDir, file)),
        mime: "application/octet-stream",
      });
      return ["#EXTINF:1.0,", `/hls/misleading/frame_${idx}.jpg`];
    }),
    "#EXT-X-ENDLIST",
  ].join("\n");
  routes.set("/hls/playlist-as-video.mp4", {
    status: 200,
    content: Buffer.from(misleadingSegPlaylist),
    mime: "application/vnd.apple.mpegurl",
  });

  const livePlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:1",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXTINF:1.0,",
    "/hls/low/seg_000.ts",
    "#EXTINF:1.0,",
    "/hls/low/seg_001.ts",
  ].join("\n");
  routes.set("/hls/live.m3u8", { status: 200, content: Buffer.from(livePlaylist), mime: "application/vnd.apple.mpegurl" });

  const dashManifest = routes.get("/dash/manifest.mpd");
  routes.set("/dash/opaque-manifest", { status: 200, content: dashManifest.content, mime: "application/dash+xml" });
  routes.set("/dash/minimized-xml-manifest", { status: 200, content: dashManifest.content, mime: "application/xml" });

  // Negative scenarios
  const encryptedHls = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    '#EXT-X-KEY:METHOD=AES-128,URI="/hls/key.bin"',
    "#EXTINF:1.0,",
    "/hls/low/seg_000.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  routes.set("/neg/encrypted.m3u8", { status: 200, content: Buffer.from(encryptedHls), mime: "application/vnd.apple.mpegurl" });

  const protectedDash = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="1" bandwidth="500000"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  routes.set("/neg/protected.mpd", { status: 200, content: Buffer.from(protectedDash), mime: "application/dash+xml" });

  const xxeManifest = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><MPD>&xxe;</MPD>`;
  routes.set("/neg/xxe.mpd", { status: 200, content: Buffer.from(xxeManifest), mime: "application/dash+xml" });

  routes.set("/neg/http-401.mp4", { status: 401, content: Buffer.from("Unauthorized"), mime: "text/plain" });
  routes.set("/neg/http-403.mp4", { status: 403, content: Buffer.from("Forbidden"), mime: "text/plain" });
  routes.set("/neg/misleading.mp4", { status: 200, content: Buffer.from('{"not":"media"}'), mime: "application/json" });
  routes.set("/neg/html-as-video.mp4", { status: 200, content: Buffer.from("<!doctype html><html><body>Error</body></html>"), mime: "video/mp4" });
  routes.set("/neg/malformed.mp4", { status: 200, content: Buffer.from("NOT_A_VALID_MP4_HEADER_BYTES"), mime: "video/mp4" });
  // Scenario K: Master HLS whose child variant returns 403
  const failedChildMaster = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,CODECS="avc1.42e01e,mp4a.40.2"',
    "/neg/denied-variant.m3u8",
  ].join("\n");
  routes.set("/neg/failed-child-master.m3u8", {
    status: 200,
    content: Buffer.from(failedChildMaster),
    mime: "application/vnd.apple.mpegurl",
  });
  routes.set("/neg/denied-variant.m3u8", {
    status: 403,
    content: Buffer.from("Forbidden"),
    mime: "text/plain",
  });
  // Scenario L: fMP4 HLS missing #EXT-X-MAP
  const fmp4NoInit = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXTINF:1.0,",
    "/hls/fmp4/frag_000.m4s",
    "#EXT-X-ENDLIST",
  ].join("\n");
  routes.set("/neg/fmp4-no-init.m3u8", {
    status: 200,
    content: Buffer.from(fmp4NoInit),
    mime: "application/vnd.apple.mpegurl",
  });
  // Scenario P: Proprietary protection-dependent manifest without #EXT-X-KEY
  const proprietaryManifest = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    '#EXT-X-PROPRIETARY-DRM-TOKEN:SESSION="synthetic",CIPHER="custom"',
    "#EXTINF:1.0,",
    "/hls/low/seg_000.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  routes.set("/neg/proprietary-drm.m3u8", {
    status: 200,
    content: Buffer.from(proprietaryManifest),
    mime: "application/vnd.apple.mpegurl",
  });
  // Scenario Q: Expired source (HTTP 410)
  const expiredMaster = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240',
    "/neg/expired-child.m3u8",
  ].join("\n");
  routes.set("/neg/expired-master.m3u8", {
    status: 200,
    content: Buffer.from(expiredMaster),
    mime: "application/vnd.apple.mpegurl",
  });
  routes.set("/neg/expired-child.m3u8", {
    status: 410,
    content: Buffer.from("Gone"),
    mime: "text/plain",
  });

  return {
    workDir,
    routes,
    buffers: { mp4Bytes, videoOnlyBytes, audioOnlyBytes, wavBytes, webmBytes },
    cleanup() {
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

function createLabHttpServer(routes, { corsAllowed = true } = {}) {
  return createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const entry = routes.get(pathname);
    if (!entry) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const headers = {
      "Content-Type": entry.mime,
      "Accept-Ranges": "bytes",
      ...(corsAllowed ? { "Access-Control-Allow-Origin": "*" } : {}),
    };

    if (entry.status !== 200) {
      res.writeHead(entry.status, headers);
      res.end(entry.content);
      return;
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (match) {
        const start = Number(match[1]);
        const end = match[2]
          ? Math.min(Number(match[2]), entry.content.length - 1)
          : entry.content.length - 1;
        if (start >= 0 && start <= end && end < entry.content.length) {
          const slice = entry.content.subarray(start, end + 1);
          res.writeHead(206, {
            ...headers,
            "Content-Range": `bytes ${start}-${end}/${entry.content.length}`,
            "Content-Length": String(slice.length),
          });
          res.end(slice);
          return;
        }
      }
    }

    res.writeHead(200, {
      ...headers,
      "Content-Length": String(entry.content.length),
    });
    res.end(entry.content);
  });
}

export async function startMediaTestLab({
  primaryHost = "127.0.0.1",
  crossOriginHost = "127.0.0.1",
} = {}) {
  const fixtures = buildMediaLabFixtures();
  const primaryServer = createLabHttpServer(fixtures.routes, { corsAllowed: true });
  const crossOriginServer = createLabHttpServer(fixtures.routes, { corsAllowed: false });

  await new Promise((resolve) => primaryServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => crossOriginServer.listen(0, "127.0.0.1", resolve));

  const primaryPort = primaryServer.address().port;
  const crossOriginPort = crossOriginServer.address().port;
  const primaryOrigin = `http://${primaryHost}:${primaryPort}`;
  const crossOrigin = `http://${crossOriginHost}:${crossOriginPort}`;

  const addHtml = (pathname, html) => {
    fixtures.routes.set(pathname, {
      status: 200,
      content: Buffer.from(html, "utf8"),
      mime: "text/html; charset=utf-8",
    });
  };

  // Reproducible local scenario dashboard
  addHtml(
    "/",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>FrilLens Media Test Lab</title></head>
<body>
  <h1>FrilLens Deterministic Media Test Lab</h1>
  <ul>
    <li><a href="/scenarios/native.html">Native HTML5 Progressive Media (MP4, WebM, WAV, Extensionless)</a></li>
    <li><a href="/scenarios/adaptive.html">Authorized HLS &amp; DASH Manifests</a></li>
    <li><a href="/scenarios/blob-and-stream.html">Ordinary Blob, MSE, and MediaStream</a></li>
    <li><a href="/scenarios/frames.html">Same-Origin, Nested, and Cross-Origin Embedded Frames</a></li>
    <li><a href="/scenarios/cooperative-hybrid.html">Cooperative Hybrid Transport Diagnostics</a></li>
    <li><a href="/scenarios/negative.html">Negative Security &amp; Protection Scenarios</a></li>
  </ul>
</body></html>`,
  );

  // 1. Native HTML5 Progressive Media
  addHtml(
    "/scenarios/native.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Native Media Scenario</title></head>
<body>
  <video id="native-mp4" src="/media/progressive.mp4" muted playsinline preload="metadata"></video>
  <video id="native-webm" src="/media/progressive.webm" muted playsinline preload="metadata"></video>
  <video id="native-extensionless" src="/media/extensionless-mp4" muted playsinline preload="metadata"></video>
  <audio id="native-wav" src="/media/audio-only.wav" preload="metadata"></audio>
  <script>
    Promise.all(
      Array.from(document.querySelectorAll("video, audio")).map(
        (el) =>
          new Promise((resolve) => {
            if (el.readyState >= 1) return resolve();
            el.addEventListener("loadedmetadata", resolve, { once: true });
            el.addEventListener("error", resolve, { once: true });
            setTimeout(resolve, 3000);
          }),
      ),
    ).then(() => {
      document.body.dataset.scenarioReady = "true";
    });
  </script>
</body></html>`,
  );

  // 2. Authorized HLS & DASH (canonical, generic MIME, misleading ext + .jpg TS, fMP4 HLS, DASH)
  addHtml(
    "/scenarios/adaptive.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Adaptive Streaming Scenario</title></head>
<body>
  <video id="mse-adaptive" muted playsinline></video>
  <script>
    if (typeof MediaSource !== "undefined") {
      const ms = new MediaSource();
      document.getElementById("mse-adaptive").src = URL.createObjectURL(ms);
    }
    window.__fetchAdaptiveManifests = () =>
      Promise.all([
        fetch("/hls/master.m3u8").then((r) => r.text()),
        fetch("/hls/generic-mime.m3u8").then((r) => r.text()),
        fetch("/hls/playlist-as-video.mp4").then((r) => r.text()),
        fetch("/hls/fmp4/index.m3u8").then((r) => r.text()),
        fetch("/dash/manifest.mpd").then((r) => r.text()),
      ]);
    window.__fetchAdaptiveManifests().then(() => {
      document.body.dataset.scenarioReady = "true";
    });
  </script>
</body></html>`,
  );

  // 3. Ordinary Blob, MSE, and MediaStream
  addHtml(
    "/scenarios/blob-and-stream.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Blob, MSE &amp; MediaStream Scenario</title></head>
<body>
  <video id="ordinary-blob" muted playsinline preload="metadata"></video>
  <video id="mse-blob" muted playsinline></video>
  <video id="media-stream" muted playsinline autoplay></video>
  <canvas id="src-canvas" width="64" height="64"></canvas>
  <script>
    (async () => {
      const mp4 = await fetch("/media/progressive.mp4").then((r) => r.blob());
      const blobEl = document.getElementById("ordinary-blob");
      blobEl.src = URL.createObjectURL(mp4);
      if (typeof MediaSource !== "undefined") {
        const ms = new MediaSource();
        document.getElementById("mse-blob").src = URL.createObjectURL(ms);
      }
      const canvas = document.getElementById("src-canvas");
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#2266aa";
        ctx.fillRect(0, 0, 64, 64);
      }
      if (typeof canvas.captureStream === "function") {
        document.getElementById("media-stream").srcObject = canvas.captureStream(10);
      }
      await new Promise((resolve) => {
        if (blobEl.readyState >= 1) return resolve();
        blobEl.addEventListener("loadedmetadata", resolve, { once: true });
        setTimeout(resolve, 3000);
      });
      document.body.dataset.scenarioReady = "true";
    })();
  </script>
</body></html>`,
  );

  // 4. Child frames & Frame Lifecycle Scenario
  addHtml(
    "/scenarios/child-video.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Child Frame v1</title></head>
<body>
  <video id="child-mp4" src="/media/progressive.mp4" muted playsinline preload="metadata"></video>
</body></html>`,
  );
  addHtml(
    "/scenarios/child-video-v2.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Child Frame v2</title></head>
<body>
  <video id="child-v2" src="/media/video-only.mp4" muted playsinline preload="metadata"></video>
</body></html>`,
  );
  addHtml(
    "/scenarios/frames.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Embedded Frames Scenario</title></head>
<body>
  <video id="top-video" src="/media/progressive.mp4" muted playsinline preload="metadata"></video>
  <iframe id="same-origin-frame" src="/scenarios/child-video.html"></iframe>
  <iframe id="cross-origin-frame" src="${crossOrigin}/scenarios/child-video.html"></iframe>
  <script>
    window.__navigateSameOriginFrame = () => {
      document.getElementById("same-origin-frame").src = "/scenarios/child-video-v2.html";
    };
    window.__removeSameOriginFrame = () => {
      document.getElementById("same-origin-frame")?.remove();
    };
    window.addEventListener("load", () => {
      document.body.dataset.scenarioReady = "true";
    });
  </script>
</body></html>`,
  );

  // 5. Cooperative Hybrid Transport Diagnostic Scenario (explicitly not WebRTC capture)
  addHtml(
    "/scenarios/cooperative-hybrid.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Cooperative Hybrid Diagnostic</title></head>
<body>
  <video id="coop-video" muted playsinline></video>
  <script>
    window.__frillensCooperativeTransport = {
      source: "cooperative_test_player",
      httpBytes: 12000,
      peerBytes: 24000,
      verified: true,
    };
    fetch("/hls/master.m3u8")
      .then((r) => r.text())
      .then(() => {
        document.body.dataset.scenarioReady = "true";
      });
  </script>
</body></html>`,
  );

  // 6. Negative Security & Compatibility Scenarios
  addHtml(
    "/scenarios/negative.html",
    `<!doctype html>
<html><head><meta charset="utf-8"><title>Negative Security Scenarios</title></head>
<body>
  <video id="misleading-mp4" src="/neg/misleading.mp4" muted playsinline></video>
  <video id="html-as-video" src="/neg/html-as-video.mp4" muted playsinline></video>
  <script>
    window.__fetchNegativeManifests = () =>
      Promise.all([
        fetch("/neg/encrypted.m3u8").then((r) => r.text()).catch(() => {}),
        fetch("/neg/protected.mpd").then((r) => r.text()).catch(() => {}),
        fetch("/neg/proprietary-drm.m3u8").then((r) => r.text()).catch(() => {}),
        fetch("/neg/failed-child-master.m3u8").then((r) => r.text()).catch(() => {}),
        fetch("/neg/fmp4-no-init.m3u8").then((r) => r.text()).catch(() => {}),
        fetch("/neg/expired-master.m3u8").then((r) => r.text()).catch(() => {}),
        fetch("/neg/http-403.mp4").catch(() => {}),
      ]);
    window.__fetchNegativeManifests().then(() => {
      document.body.dataset.scenarioReady = "true";
    });
  </script>
</body></html>`,
  );

  return {
    primaryOrigin,
    crossOrigin,
    routes: fixtures.routes,
    buffers: fixtures.buffers,
    async close() {
      await Promise.all([
        new Promise((resolve) => primaryServer.close(resolve)),
        new Promise((resolve) => crossOriginServer.close(resolve)),
      ]);
      fixtures.cleanup();
    },
  };
}

if (process.argv.includes("--serve")) {
  startMediaTestLab().then((lab) => {
    process.stdout.write(
      `FrilLens Media Test Lab running:\n  Dashboard:    ${lab.primaryOrigin}/\n  Cross-Origin: ${lab.crossOrigin}/\n`,
    );
  });
}
