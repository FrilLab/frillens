import {
  Camera,
  Check,
  Copy,
  Grid2x2,
  SkipBack,
  SkipForward,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  copyFrameBlobToClipboard,
  extractCurrentVideoFrame,
  generateVideoStoryboard,
} from "../../lib/video/preview/frame-extractor";
import type { attachStreamingPreview } from "../../lib/video/preview/mse-controller";
import {
  sanitizeVideoFilename,
  type UrlPolicyOptions,
} from "../../lib/video/security/media-policy";
import type { VideoAsset } from "../../types/video";
import { Button } from "../ui/button";

const PLAYBACK_RATES = [0.5, 1, 1.5, 2] as const;

function saveLocalBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function VideoPreview({
  src,
  streamAsset,
  urlPolicy,
  sourceVideoId = "video",
  filename = "video",
  onDimensions,
  onError,
}: {
  src?: string | undefined;
  streamAsset?: VideoAsset | null | undefined;
  urlPolicy?: UrlPolicyOptions | undefined;
  sourceVideoId?: string;
  filename?: string;
  onDimensions: (dimensions: string) => void;
  onError: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [ready, setReady] = useState(false);
  const [speedIndex, setSpeedIndex] = useState(1);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [frameError, setFrameError] = useState<string | null>(null);

  useEffect(() => {
    if (src || !streamAsset || !videoRef.current) return;
    if (streamAsset.protocol !== "hls" && streamAsset.protocol !== "dash") {
      return;
    }
    const video = videoRef.current;
    let disposed = false;
    let handle: ReturnType<typeof attachStreamingPreview> | undefined;
    void import("../../lib/video/preview/mse-controller")
      .then(({ attachStreamingPreview }) => {
        if (disposed) return;
        handle = attachStreamingPreview(video, streamAsset, {
          urlPolicy,
          onError: () => {
            if (!disposed) onError();
          },
        });
      })
      .catch(() => {
        if (!disposed) onError();
      });
    return () => {
      disposed = true;
      handle?.dispose();
    };
  }, [src, streamAsset, urlPolicy, onError]);

  const msg = (key: string) => chrome.i18n.getMessage(key) || key;

  function stepFrame(deltaSeconds: number) {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration)) return;
    video.pause();
    video.currentTime = Math.max(
      0,
      Math.min(video.duration, video.currentTime + deltaSeconds),
    );
  }

  function cycleSpeed() {
    const video = videoRef.current;
    const nextIdx = (speedIndex + 1) % PLAYBACK_RATES.length;
    setSpeedIndex(nextIdx);
    if (video) {
      video.playbackRate = PLAYBACK_RATES[nextIdx] ?? 1;
    }
  }

  async function handleCopyFrame() {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    setFrameError(null);
    try {
      const { blob } = await extractCurrentVideoFrame(video, {
        sourceVideoId,
        format: "png",
      });
      await copyFrameBlobToClipboard(blob);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setFrameError(msg("videoErrorPreviewUnsupported"));
    } finally {
      setBusy(false);
    }
  }

  async function handleDownloadFrame() {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    setFrameError(null);
    try {
      const { blob, metadata } = await extractCurrentVideoFrame(video, {
        sourceVideoId,
        format: "png",
      });
      const tsLabel = Math.floor(metadata.timestamp);
      const outName = sanitizeVideoFilename(
        `${filename}-frame-${tsLabel}s`,
        "png",
      );
      saveLocalBlob(blob, outName);
    } catch {
      setFrameError(msg("videoErrorPreviewUnsupported"));
    } finally {
      setBusy(false);
    }
  }

  async function handleStoryboard() {
    const video = videoRef.current;
    if (!video || busy) return;
    setBusy(true);
    setFrameError(null);
    try {
      const { blob } = await generateVideoStoryboard(video, {
        frameCount: 9,
        columns: 3,
        format: "jpeg",
        includeTimestamps: true,
      });
      const outName = sanitizeVideoFilename(`${filename}-storyboard`, "jpg");
      saveLocalBlob(blob, outName);
    } catch {
      setFrameError(msg("videoErrorPreviewUnsupported"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex w-full flex-col gap-1.5">
      {/* biome-ignore lint/a11y/useMediaCaption: The inspected file has no supplied caption tracks. */}
      <video
        ref={videoRef}
        src={src}
        aria-label={chrome.i18n.getMessage("previewTitle")}
        controls
        controlsList="nodownload"
        disablePictureInPicture
        playsInline
        preload="metadata"
        className="asset-preview-background max-h-80 w-full rounded-sm object-contain"
        onLoadedMetadata={({ currentTarget: video }) => {
          if (
            Number.isFinite(video.duration) &&
            video.videoWidth > 0 &&
            video.videoHeight > 0 &&
            video.videoWidth <= 16384 &&
            video.videoHeight <= 16384 &&
            video.videoWidth * video.videoHeight <= 40_000_000
          ) {
            setReady(true);
            onDimensions(`${video.videoWidth} × ${video.videoHeight}`);
          } else {
            video.removeAttribute("src");
            video.load();
            onError();
          }
        }}
        onEncrypted={({ currentTarget: video }) => {
          video.removeAttribute("src");
          video.load();
          onError();
        }}
        onError={onError}
      />
      {ready && (
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => stepFrame(-1 / 30)}
            title={msg("videoFrameStepBack")}
            aria-label={msg("videoFrameStepBack")}
          >
            <SkipBack className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => stepFrame(1 / 30)}
            title={msg("videoFrameStepForward")}
            aria-label={msg("videoFrameStepForward")}
          >
            <SkipForward className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={cycleSpeed}
            title={msg("videoPlaybackSpeed")}
          >
            {PLAYBACK_RATES[speedIndex]}x
          </Button>
          <div className="mx-0.5 h-3.5 w-px bg-border" />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void handleCopyFrame()}
            title={msg("videoCopyFrame")}
          >
            {copied ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
            <span className="text-[11px]">
              {copied ? msg("videoFrameCopied") : msg("videoCopyFrame")}
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void handleDownloadFrame()}
            title={msg("videoDownloadFrame")}
          >
            <Camera className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void handleStoryboard()}
            title={msg("videoGenerateStoryboard")}
          >
            <Grid2x2 className="size-3.5" aria-hidden="true" />
            <span className="text-[11px]">
              {msg("videoGenerateStoryboard")}
            </span>
          </Button>
        </div>
      )}
      {frameError && (
        <p className="text-[11px] text-muted-foreground">{frameError}</p>
      )}
    </div>
  );
}
