# FrilLens Video Downloader & Streaming Media Engine

> **Frozen historical implementation reference — FrilLens Plus track.** This engine is outside the future public FrilLens scope. Do not implement or extend it in this repository. The code has not yet been removed from this tree; retain its existing protections and tests until the dedicated separation PR. This document is not a public release feature list. See [AGENTS.md](../AGENTS.md).

## 1. Architecture Overview

The Video Downloader & Streaming Media Engine lives under `lib/video/`, `types/video.ts`, and `components/video/` so that video-specific streaming, muxing, and recording logic remains cleanly isolated from the shared Asset Processing pipeline.

```text
types/video.ts                   — VideoAsset, VideoVariant, DownloadJob, LiveRecordingState, VideoResourceBudget
lib/video/
  security/
    media-policy.ts              — URL scheme/host/private-network/redirect enforcement, filename sanitization, URL redaction
    protected-media-detector.ts  — EME, HLS #EXT-X-KEY, DASH ContentProtection, MP4 pssh/encv/enca detection
    manifest-validation.ts       — Bounded manifest size & XXE/DOCTYPE rejection
  protocols/
    progressive/                 — Credentialless HEAD probe & bounded Range reader (aborts on HTTP 200)
    hls/                         — Structural RFC 8216 master & media playlist parser
    dash/                        — Safe, bounded, XXE-free MPD parser (SegmentTemplate, SegmentTimeline, SegmentList, SegmentBase)
  discovery/
    media-evidence.ts            — Unified orthogonal MediaEvidence builder (playback, transport, protocol, container, protection, access, validation)
    evidence-merge.ts            — Deterministic monotonic evidence merger with provenance tracking & stale-generation rejection
    manifest-detector.ts         — HLS/DASH manifest & segment recognition (supports extensionless URLs)
    media-grouping.ts            — Logical VideoAsset grouping, ambiguous-directory guard & segment deduplication
    source-resolution.ts         — Bounded source-resolution layer with contradictory MIME/extension detection
  awareness/
    playback-detector.ts         — Independent playback mechanism classification (native, ordinary_blob, potential_mse, confirmed_mse, media_stream, unknown)
    transport-evidence.ts        — Independent transport classification (http, webrtc, hybrid, unknown) via HTTP evidence & cooperative stats only
    media-state.ts               — Orthogonal access state & honest user-facing diagnostic state mapping
  inspection/
    container-validator.ts       — Structural ISO BMFF (progressive/init/fragment/protection), 188-byte MPEG-TS packet, and non-media/image rejection validators
    format-detector.ts           — Magic-byte + structural container + MIME + Content-Disposition + URL detection & independent MediaCapabilities
    video-metadata.ts            — Partial Range MOOV inspection (head + tail) + existing file-type/mediainfo.js reuse
  processing/
    codec-compat.ts              — Codec/container compatibility matrix (never renames incompatible codecs to .mp4)
    mp4-boxes.ts                 — ISO BMFF box parser/writer, dual-track moov merger, moof/tfdt rewriter
    ts-demuxer.ts                — 188-byte MPEG-TS demuxer (PAT/PMT/PES, H.264 Annex-B -> AVCC, AAC ADTS -> raw + ASC)
    fmp4-muxer.ts                — O(1)-memory incremental MPEG-TS->fMP4 transmuxer & dual-track fMP4 A/V muxer
    segment-fetcher.ts           — Bounded-concurrency ordered segment fetcher with exponential backoff & dedupe
    stream-pipeline.ts           — End-to-end HLS VOD & DASH VOD streaming download/muxing pipelines
  storage/
    temporary-media-store.ts     — OPFS-backed temporary media storage with quota checks & cleanup
    streaming-file-writer.ts     — Incremental FileSystemFileHandle / OPFS streaming sink
  download/
    download-manager.ts          — Persistent view-owned download queue, native chrome.downloads tracking, restart reconciliation
    live-recorder.ts             — User-initiated live HLS recording with sliding-window dedupe & graceful finalization
  preview/
    thumbnail-generator.ts       — Representative non-black frame sampling & bounded 8 MiB LRU Blob cache
    frame-extractor.ts           — Current frame copy/download (PNG/JPEG/WebP) & explicit storyboard contact sheets
    mse-controller.ts            — Incremental MediaSource (MSE) HLS/DASH preview playback
  workers/
    media-processing.worker.ts   — Dedicated Web Worker for incremental off-main-thread TS/fMP4 muxing
    video-worker-client.ts       — Transferable-buffer incremental worker client used by stream-pipeline.ts
  adapters/
    asset-bridge.ts              — Adapter bridging FrilLens Asset <-> VideoAsset
    quick-video-manifest.ts      — Lazy authorized HLS/DASH manifest enrichment & protection enforcement
components/
  assets/video-preview.tsx       — Enhanced preview with MSE streaming support, frame-stepping, speed control, frame export & storyboard
  video/use-video-download-controller.ts — View-owned React controller uniting VideoDownloadManager, LiveStreamRecorder & OperationClient
  video/quick-video-section.tsx  — Quick Mode detail integration rendering MSE preview and VideoDownloadPanel
  video/video-download-panel.tsx — Quality/audio/output selection, live recording, and job progress UI
```

## 2. Format & Protocol Capability Matrix

| Format / Protocol | Discovery | Metadata | Preview | Direct Download | Streaming Download | Muxing | Transcoding |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MP4 / M4V / MOV | Yes | Yes (Range + MOOV + MediaInfo) | Yes | Yes (Native) | N/A | N/A | No |
| WebM / WebM Audio | Yes | Yes (Header + MediaInfo) | Yes | Yes (Native) | N/A | No (remuxing planned) | No |
| MKV / AVI / MPEG / 3GP / OGV | Yes | Yes (Signature + MediaInfo) | Container-dependent | Yes (Native) | N/A | No | No |
| MP3 / M4A / AAC / WAV / FLAC / OGG / Opus | Yes | Yes | Yes | Yes (Native) | N/A | No | No |
| HLS (MPEG-TS, H.264 + AAC) | Yes | Yes (Manifest) | Yes (MSE) | N/A | Yes | Yes (Incremental TS -> fMP4) | No |
| HLS (fMP4 / CMAF) | Yes | Yes (Manifest) | Yes (MSE) | N/A | Yes | Yes (Init + moof/mdat, separate audio) | No |
| DASH (fMP4 / CMAF VOD) | Yes | Yes (MPD) | Yes (MSE) | N/A | Yes | Yes (Dual-track Video + Audio fMP4) | No |
| Live HLS (Unencrypted) | Yes | Yes (Manifest) | Yes (MSE) | N/A | Yes (User-initiated recording) | Yes (Incremental fMP4) | No |
| Encrypted HLS / DASH DRM / EME | Detected | Limited | Blocked | Blocked | Blocked | Blocked | No |

## 3. Execution & MV3 Lifecycle Boundaries

In alignment with FrilLens's MV3 policy (`AGENTS.md`):
- **No additional manifest permissions** are requested (`activeTab`, `downloads`, `scripting`, `sidePanel`, `storage` and existing `optional_host_permissions` remain unchanged).
- **No offscreen documents, manifest content scripts, or Service Worker keep-alive loops** are introduced.
- Streaming downloads, muxing, and live recording are **view-owned** (Popup / Side Panel / DevTools Panel) with off-main-thread Worker processing and OPFS / `FileSystemFileHandle` incremental writes.
- Native progressive downloads are handed off to `chrome.downloads.download` and reconciled via `chrome.storage.session` metadata across restarts.

## 4. Security, Privacy & Chrome Web Store Compliance

- All discovered URLs, manifests, and segments are treated as untrusted.
- Protection checks (`assertMediaDownloadAllowed`, `detectProtectedMedia`) are enforced inside the download and streaming services, not only in UI components.
- Encrypted HLS (`#EXT-X-KEY` != `NONE`), DASH `ContentProtection`, EME `mediaKeys` / `encrypted` events, MP4 `pssh`/`encv`/`enca` boxes, and restricted platforms (including YouTube hosts) are blocked consistently.
- XML parsing rejects `<!DOCTYPE` and `<!ENTITY` declarations and enforces nesting and segment limits.
- Sensitive query parameters (`token`, `sig`, `auth`, `key`, `expires`, `x-amz*`, etc.) are redacted before logging.

## 5. Parallel Agent Integration Point

The parallel Asset Processing branch (`mors119/feat-adaptive-asset-processing`) introduces a shared `BinarySource` and orthogonal asset state model. `lib/video/adapters/asset-bridge.ts` is the designated single integration point for connecting `VideoAsset` records to `BinarySource` once that branch merges, without requiring refactoring inside `lib/video/`.

## 6. Known Limitations

- Progressive media is downloaded unchanged; no track extraction or container conversion is offered for direct URL downloads.
- Supported streaming remuxing produces MP4, or M4A for supported audio-only requests. Mixed-track fMP4 cannot yet be split by the existing muxer; track-only requests require a separate matching track and fail explicitly otherwise. MPEG-TS track extraction and separate-track DASH remain supported. Separate MPEG-TS audio renditions and live HLS with separate audio renditions are not supported; these fail rather than silently omit audio.
- WebM dual-track (VP9 + Opus) muxing is not yet implemented; WebM progressive files download directly in their original `.webm` container.
- Low-Latency HLS (LL-HLS), HEVC-in-MPEG-TS transmuxing, and client-side re-encoding/transcoding are deferred to P2.
- Multi-period DASH manifests with mismatched codec configurations across periods are not concatenated into a single MP4.
- Cross-origin `<video>` frame extraction and storyboards require CORS-accessible sources; canvas tainting is never bypassed.

### Extensionless manifest discovery & source resolution

The opted-in Quick observer admits HLS/DASH candidates by recognized Resource Timing MIME metadata (`application/vnd.apple.mpegurl`, `application/x-mpegurl`, `audio/mpegurl`, `audio/x-mpegurl`, `application/dash+xml`, plus Chromium's Resource Timing-minimized `application/xml` only for extensionless URLs with explicit `dash`/`mpd`/`manifest` path tokens) as well as pathname suffix (`.m3u8`/`.mpd`). It also propagates advisory `video/*` and `audio/*` MIME types to already-observed DOM `<video>`/`<audio>` elements without admitting arbitrary fetch/XHR requests, JSON APIs, analytics endpoints, or individual streaming segments (`.m4s`, `.m4f`, `.fmp4`, `.ts`, `video/iso.segment`, `audio/iso.segment`, `video/mp2t`).

Discovery evidence is explicitly kept distinct from validated media:
- MIME and URL metadata are advisory only and never establish content validity or download authorization.
- Selecting an observed manifest candidate invokes the bounded manifest fetcher and cross-verifies actual manifest syntax (`#EXTM3U` / `<MPD`) from response bytes before parsing.
- Selecting an observed HTTP(S) DOM media candidate with missing or ambiguous metadata runs a bounded 64 KiB Range prefix check (`resolveObservedCandidatePrefix`) with request timeout, strict `Content-Range` validation, HTTP 200 stream abort, and MP4 protection-box scanning. Prefix inspection establishes `validationStatus: "partially_validated"` and `protectionStatus: "unknown"` (never claiming the complete file is verified or proven unprotected).
- Late EME protection (`mediaKeys` / `encrypted` events) invalidates cached manifest inspections and immediately blocks queued, active, and retried jobs in `VideoDownloadManager`.
- Multiple simultaneous `srcObject` media elements receive stable, document-scoped `WeakMap` element identities (`elementId`) kept separate from downloadable URLs.
- Output filenames preserve actual container extensions (`webm`, `mp3`, `wav`, `flac`, `ogg`, `mkv`, `mov`, etc.) and never fabricate `.mp4` for unknown or non-MP4 containers.
- Document-local `blob:` `<video>`/`<audio>` elements are distinguished between ordinary downloadable Blobs and MSE-backed streams: `srcObject`, live `Infinity`-duration MSE blobs, and MediaSource `blob:` URLs whose local fetch fails transition to the non-downloadable `unresolved_stream` state (*"Streaming media detected. The original media source could not be identified."*) rather than being treated as downloadable files.
- Existing protection checks and origin policies always take precedence: EME (`mediaKeys` / `encrypted` events) conservatively marks observed manifests and media elements protected and never downgrades them.
- Independent media players sharing a directory are kept separate; ambiguous directories never guess segment ownership.
- **Structural container validation & unknown-segment resolution:** `inferSegmentContainer()` keeps unrecognized segment filenames as `"unknown"` rather than defaulting to MPEG-TS. Streaming pipelines (`stream-pipeline.ts`, `mse-controller.ts`, `live-recorder.ts`) structurally validate segment 0 in memory without duplicate network reads (188-byte MPEG-TS packet cadence and ISO BMFF `ftyp`/`moov`/`mvex`/`moof`/`mdat` layout) and reject HTML, JSON, image payloads, truncated MP4s, and malformed TS packets. Initialization segments and media fragments are never classified as standalone progressive videos.
- **Honest HLS/DASH child-playlist inspection & RFC 8216 tag policy:** Master-playlist inspection (`quick-video-manifest.ts`) distinguishes master parsing, selected-variant inspection, external audio rendition inspection, and required initialization validation (`#EXT-X-MAP` / DASH init). Failed child playlists (e.g., 401/403/410/network error) preserve parent metadata, report the real failure category (`PERMISSION_DENIED`, `SOURCE_EXPIRED`, `NETWORK_ERROR`), disable download/preview/recording, never silently switch variants, and offer explicit user retry. Harmless unknown optional HLS tags (such as `#EXT-X-CUE-OUT`) are ignored; unsupported mandatory features (`#EXT-X-I-FRAMES-ONLY`, `#EXT-X-SKIP`, URI template variables) fail explicitly (`UNSUPPORTED_MANIFEST`); proprietary protection-dependent tags remain blocked in both UI and streaming/recording services (`PROTECTED_MEDIA`).
- **Media Evidence UI & canonical observation keys:** URL-less `srcObject` / `MediaStream` / `MSE` players render compact, orthogonal `MediaEvidence` diagnostics (`Playback`, `Transport`, and honest diagnostic state) without enabling downloads or inferring WebRTC from `MediaStream` alone. `quickObserver` scans open Shadow DOM roots within bounded limits and shares an order-independent canonical discovery-scope key with `collectDocumentAssets` across Chromium's `chrome.scripting.executeScript` argument serialization.

#### Supported vs. intentionally unsupported scenarios
- **Supported:** Native HTML5 progressive `<video>`/`<audio>` (including extensionless URLs with Resource Timing MIME or bounded prefix resolution), ordinary document-local Blob media, HLS.js / DASH.js / Shaka / Video.js streams when an authorized unencrypted HLS or DASH manifest is observed via DOM or Resource Timing (including generic `application/octet-stream` manifests, misleading manifest/segment extensions, and fMP4 `#EXT-X-MAP` streams), dynamically initialized players, and multiple independent players.
- **Intentionally unsupported (by security & CWS policy):** DRM/EME-protected media, encrypted HLS (`#EXT-X-KEY` != `NONE`), proprietary protection-dependent HLS manifests, DASH `ContentProtection`, restricted platforms, global `fetch`/`XMLHttpRequest`/`MediaSource` monkey-patching, `SourceBuffer` payload interception, decrypted frame capture, WebRTC DataChannel / P2P-only payload capture (e.g., P2P Media Loader peers without an observed HTTP(S) manifest), and speculative URL/API probing.

Browser QA (`pnpm test:e2e:video` and `pnpm test:e2e:media-lab`) exercises extensionless HLS/DASH, generic-MIME HLS (`application/octet-stream`), misleading-extension HLS (`.mp4` manifest with `.jpg` MPEG-TS segments and harmless unknown tags), fMP4 HLS (`#EXT-X-MAP`), encrypted/proprietary-DRM blocking, failed/expired/missing-init child playlists, HTML/JSON-as-video rejection, unresolved MSE & `MediaStream` UI `MediaEvidence`, embedded same-origin/cross-origin frame lifecycle, and video-only selective discovery using synthetic fixtures verified with FFmpeg and `ffprobe`.
