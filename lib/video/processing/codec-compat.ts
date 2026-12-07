import type {
  OutputContainerChoice,
  VideoContainerFormat,
  VideoProtocol,
} from "../../../types/video";

/** Only the output containers actually produced by the download engine. */
export function downloadOutputFormat(
  protocol: VideoProtocol,
  audioOnly = false,
): OutputContainerChoice {
  if (protocol === "hls" || protocol === "dash") {
    return audioOnly ? "audio" : "mp4";
  }
  return "original";
}

export interface CodecCompatibility {
  compatibleOutputs: OutputContainerChoice[];
  recommendedOutput: OutputContainerChoice;
  recommendedExtension: string;
  mimeType: string;
}

const MP4_VIDEO_CODECS =
  /^(?:avc1|avc3|h264|hev1|hvc1|hevc|av01|av1|mp4v|vp09)/i;
const MP4_AUDIO_CODECS = /^(?:mp4a|aac|ac-3|ec-3|opus|flac|alac|mp3)/i;
const WEBM_VIDEO_CODECS = /^(?:vp8|vp08|vp9|vp09|av01|av1)/i;
const WEBM_AUDIO_CODECS = /^(?:opus|vorbis)/i;

/**
 * Maps a known container format to its canonical file extension.
 * Returns undefined for "unknown" so callers never fabricate a misleading ".mp4".
 */
export function containerFileExtension(
  container: VideoContainerFormat,
): string | undefined {
  switch (container) {
    case "unknown":
      return undefined;
    case "hls":
    case "dash":
    case "fmp4":
    case "cmaf":
      return "mp4";
    case "webm_audio":
      return "webm";
    default:
      return container;
  }
}

export function evaluateCodecCompatibility(params: {
  container: VideoContainerFormat;
  videoCodec?: string | undefined;
  audioCodec?: string | undefined;
  audioOnly?: boolean | undefined;
}): CodecCompatibility {
  const { container, videoCodec, audioCodec, audioOnly } = params;

  if (audioOnly) {
    if (
      container === "webm" ||
      container === "webm_audio" ||
      (audioCodec &&
        WEBM_AUDIO_CODECS.test(audioCodec) &&
        container !== "mp4" &&
        container !== "m4a")
    ) {
      return {
        compatibleOutputs: ["audio", "webm"],
        recommendedOutput: "audio",
        recommendedExtension: audioCodec?.toLowerCase().includes("opus")
          ? "opus"
          : "webm",
        mimeType: "audio/webm",
      };
    }
    return {
      compatibleOutputs: ["audio"],
      recommendedOutput: "audio",
      recommendedExtension:
        container === "mp3" ||
        container === "wav" ||
        container === "flac" ||
        container === "ogg"
          ? container
          : "m4a",
      mimeType:
        container === "mp3"
          ? "audio/mpeg"
          : container === "wav"
            ? "audio/wav"
            : container === "flac"
              ? "audio/flac"
              : container === "ogg"
                ? "audio/ogg"
                : "audio/mp4",
    };
  }

  const ORIGINAL_PRESERVED_CONTAINERS: Readonly<
    Partial<Record<VideoContainerFormat, { ext: string; mime: string }>>
  > = {
    mp3: { ext: "mp3", mime: "audio/mpeg" },
    aac: { ext: "aac", mime: "audio/aac" },
    m4a: { ext: "m4a", mime: "audio/mp4" },
    wav: { ext: "wav", mime: "audio/wav" },
    flac: { ext: "flac", mime: "audio/flac" },
    ogg: { ext: "ogg", mime: "audio/ogg" },
    opus: { ext: "opus", mime: "audio/opus" },
    webm_audio: { ext: "webm", mime: "audio/webm" },
    mkv: { ext: "mkv", mime: "video/x-matroska" },
    avi: { ext: "avi", mime: "video/x-msvideo" },
    mpeg: { ext: "mpeg", mime: "video/mpeg" },
    ogv: { ext: "ogv", mime: "video/ogg" },
    "3gp": { ext: "3gp", mime: "video/3gpp" },
  };
  const preserved = ORIGINAL_PRESERVED_CONTAINERS[container];
  if (preserved) {
    return {
      compatibleOutputs: ["original"],
      recommendedOutput: "original",
      recommendedExtension: preserved.ext,
      mimeType: preserved.mime,
    };
  }

  const videoOkMp4 = !videoCodec || MP4_VIDEO_CODECS.test(videoCodec);
  const audioOkMp4 = !audioCodec || MP4_AUDIO_CODECS.test(audioCodec);
  const videoOkWebm = Boolean(videoCodec && WEBM_VIDEO_CODECS.test(videoCodec));
  const audioOkWebm = !audioCodec || WEBM_AUDIO_CODECS.test(audioCodec);

  const outputs: OutputContainerChoice[] = [];

  if (container === "webm") {
    outputs.push("original", "webm");
    return {
      compatibleOutputs: outputs,
      recommendedOutput: "webm",
      recommendedExtension: "webm",
      mimeType: "video/webm",
    };
  }

  if (videoOkWebm && audioOkWebm && !videoOkMp4) {
    outputs.push("webm");
    return {
      compatibleOutputs: outputs,
      recommendedOutput: "webm",
      recommendedExtension: "webm",
      mimeType: "video/webm",
    };
  }

  if (videoOkMp4 && audioOkMp4) {
    if (container !== "hls" && container !== "dash" && container !== "ts") {
      outputs.push("original");
    }
    outputs.push("mp4");
    return {
      compatibleOutputs: outputs,
      recommendedOutput: "mp4",
      recommendedExtension:
        container === "mov" || container === "m4v" ? container : "mp4",
      mimeType: container === "mov" ? "video/quicktime" : "video/mp4",
    };
  }

  // Fallback: keep original container, never rename incompatible codecs to .mp4
  const ext =
    container === "unknown" || container === "hls" || container === "dash"
      ? "mkv"
      : container;
  return {
    compatibleOutputs: ["original"],
    recommendedOutput: "original",
    recommendedExtension: ext,
    mimeType: "application/octet-stream",
  };
}
