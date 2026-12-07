import {
  validateDashManifestText,
  validateHlsManifestText,
} from "../security/manifest-validation";

export type ManifestKind = "hls" | "dash" | null;

const NON_MANIFEST_MIMES = new Set([
  "application/json",
  "text/html",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "text/css",
  "video/mp2t",
  "video/iso.segment",
  "audio/iso.segment",
]);

/**
 * Recognizes HLS and DASH manifests from URL, Content-Type, or body prefix
 * without relying solely on file extensions.
 */
export function detectManifestKind(input: {
  url?: string | undefined;
  contentType?: string | undefined;
  bodyPrefix?: string | undefined;
}): ManifestKind {
  if (input.bodyPrefix) {
    if (validateHlsManifestText(input.bodyPrefix).valid) return "hls";
    if (validateDashManifestText(input.bodyPrefix).valid) return "dash";
  }

  const mime =
    (input.contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mime === "application/vnd.apple.mpegurl" ||
    mime === "application/x-mpegurl" ||
    mime === "audio/mpegurl" ||
    mime === "audio/x-mpegurl"
  ) {
    return "hls";
  }
  if (mime === "application/dash+xml") {
    return "dash";
  }
  if (
    mime &&
    (NON_MANIFEST_MIMES.has(mime) ||
      mime.startsWith("image/") ||
      mime.startsWith("font/"))
  ) {
    return null;
  }

  if (input.url) {
    try {
      const pathname = new URL(input.url).pathname.toLowerCase();
      if (pathname.endsWith(".m3u8")) return "hls";
      if (pathname.endsWith(".mpd")) return "dash";
    } catch {
      // ignore
    }
  }

  return null;
}

/**
 * Determines whether a discovered URL looks like an individual streaming segment
 * rather than a standalone downloadable video.
 */
export function isLikelyMediaSegmentUrl(
  url: string,
  contentType?: string,
  contentRange?: string,
): boolean {
  const mime = (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mime === "video/iso.segment" ||
    mime === "audio/iso.segment" ||
    mime === "video/mp2t"
  ) {
    return true;
  }
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.toLowerCase();
    if (/\.(?:m4s|m4f|fmp4|cmfv|cmfa|ts)$/.test(path)) return true;
    if (/(?:^|\/)(?:seg|chunk|frag|segment)[_-]?\d+/i.test(path)) return true;
    if (contentRange && /(?:^|\/)(?:init|chunk|seg)/i.test(path)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}
