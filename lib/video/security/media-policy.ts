import type {
  ProtectionStatus,
  VideoDownloadError,
  VideoErrorCode,
  VideoResourceBudget,
} from "../../../types/video";

/**
 * Default runtime resource budgets.
 * These protect memory, storage, and CPU — they are NOT arbitrary total
 * video file-size rejection thresholds.
 */
export const DEFAULT_VIDEO_BUDGET: VideoResourceBudget = {
  maxConcurrentDownloads: 2,
  maxConcurrentSegmentFetches: 4,
  maxInMemoryBufferBytes: 16 * 1024 * 1024, // 16 MiB sliding buffer
  maxWorkerCount: 1,
  maxPreviewCacheEntries: 8,
  maxThumbnailCacheBytes: 8 * 1024 * 1024, // 8 MiB bounded thumbnail store
  maxManifestBytes: 4 * 1024 * 1024, // 4 MiB manifest cap
  maxManifestSegments: 25_000, // supports ~14h of 2s segments
  maxXmlDepth: 32,
  maxLiveRecordingSeconds: 4 * 60 * 60, // 4 hours default recording guard
};

const BLOCKED_HOSTS = [
  /(?:^|\.)youtube\.com$/i,
  /(?:^|\.)youtu\.be$/i,
  /(?:^|\.)youtube-nocookie\.com$/i,
  /(?:^|\.)googlevideo\.com$/i,
  /(?:^|\.)ytimg\.com$/i,
];

const PRIVATE_IP_PATTERNS = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(?:1[6-9]|2\d|3[01])\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?fc[0-9a-f]{2}:/i,
  /^\[?fd[0-9a-f]{2}:/i,
];

export interface UrlPolicyOptions {
  /** Only enabled in explicitly authorized local test/dev configurations. */
  allowLocalhost?: boolean;
  /** Document-scoped authorized origins (active page origin + observed manifest/CDN origins). */
  authorizedOrigins?: ReadonlySet<string> | undefined;
  /** Rechecks the current document inventory without replacing active managers. */
  isOriginAuthorized?: ((origin: string) => boolean) | undefined;
}

export function createVideoError(
  code: VideoErrorCode,
  detail?: string,
  recoverable = false,
): VideoDownloadError {
  const messageMap: Record<VideoErrorCode, string> = {
    NETWORK_ERROR: "videoErrorNetwork",
    REQUEST_TIMEOUT: "videoErrorTimeout",
    PERMISSION_DENIED: "videoErrorPermission",
    SOURCE_EXPIRED: "videoErrorExpired",
    INVALID_MANIFEST: "videoErrorInvalidManifest",
    UNSUPPORTED_MANIFEST: "videoErrorUnsupportedManifest",
    MANIFEST_INSPECTION_INCOMPLETE: "videoErrorManifestIncomplete",
    QUALITY_UNAVAILABLE: "videoErrorQualityUnavailable",
    INVALID_MEDIA: "videoErrorInvalidMedia",
    UNSUPPORTED_CONTAINER: "videoErrorUnsupportedContainer",
    UNSUPPORTED_CODEC: "videoErrorUnsupportedCodec",
    PROTECTED_MEDIA: "videoErrorProtectedMedia",
    BUDGET_EXCEEDED: "videoErrorBudgetExceeded",
    STORAGE_QUOTA_EXCEEDED:
      detail && /(?:budget|working_memory)/i.test(detail)
        ? "videoErrorBudgetExceeded"
        : "videoErrorStorageQuota",
    SEGMENT_MISSING: "videoErrorSegmentMissing",
    MUXING_FAILED: "videoErrorMuxingFailed",
    TIMESTAMP_DISCONTINUITY: "videoErrorTimestampDiscontinuity",
    OUTPUT_VALIDATION_FAILED: "videoErrorOutputValidation",
    PREVIEW_UNSUPPORTED: "videoErrorPreviewUnsupported",
    DOWNLOAD_INTERRUPTED: "videoErrorDownloadInterrupted",
  };
  return {
    code,
    messageKey: messageMap[code],
    ...(detail ? { detail: detail.slice(0, 200) } : {}),
    recoverable,
  };
}

export function isRestrictedPlatformHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return BLOCKED_HOSTS.some((pattern) => pattern.test(normalized));
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local")
  ) {
    return true;
  }
  return PRIVATE_IP_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function validateMediaUrl(
  rawUrl: string,
  options: UrlPolicyOptions = {},
): { ok: true; url: URL } | { ok: false; error: VideoDownloadError } {
  if (!rawUrl || typeof rawUrl !== "string" || rawUrl.length > 8192) {
    return {
      ok: false,
      error: createVideoError("INVALID_MEDIA", "invalid_url_length"),
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      error: createVideoError("INVALID_MEDIA", "malformed_url"),
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: createVideoError(
        "PERMISSION_DENIED",
        `disallowed_scheme:${parsed.protocol}`,
      ),
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: createVideoError("PERMISSION_DENIED", "embedded_credentials"),
    };
  }
  if (isRestrictedPlatformHost(parsed.hostname)) {
    return {
      ok: false,
      error: createVideoError("PROTECTED_MEDIA", "restricted_platform_host"),
    };
  }
  if (isPrivateOrLocalHost(parsed.hostname) && !options.allowLocalhost) {
    return {
      ok: false,
      error: createVideoError("PERMISSION_DENIED", "private_network_blocked"),
    };
  }
  parsed.hash = "";
  if (
    (options.authorizedOrigins &&
      !options.authorizedOrigins.has(parsed.origin)) ||
    (options.isOriginAuthorized && !options.isOriginAuthorized(parsed.origin))
  ) {
    return {
      ok: false,
      error: createVideoError("PERMISSION_DENIED", "unauthorized_media_origin"),
    };
  }
  return { ok: true, url: parsed };
}

/**
 * Redacts sensitive query parameters and tokens before logging.
 */
export function redactMediaUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const sensitive =
      /(?:token|sig|signature|key|auth|secret|cookie|session|jwt|hdnts|policy|credential|expires|x-amz)/i;
    for (const key of [...parsed.searchParams.keys()]) {
      if (sensitive.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return "[INVALID_URL]";
  }
}

/**
 * Validates that a redirect target still satisfies URL and protection policies.
 */
export function validateRedirectUrl(
  originalUrl: string,
  redirectUrl: string,
  options: UrlPolicyOptions = {},
): { ok: true; url: URL } | { ok: false; error: VideoDownloadError } {
  const checked = validateMediaUrl(redirectUrl, options);
  if (!checked.ok) return checked;
  try {
    const orig = new URL(originalUrl);
    // Do not downgrade HTTPS to HTTP.
    if (orig.protocol === "https:" && checked.url.protocol === "http:") {
      return {
        ok: false,
        error: createVideoError("PERMISSION_DENIED", "https_downgrade_blocked"),
      };
    }
  } catch {
    return {
      ok: false,
      error: createVideoError("INVALID_MEDIA", "malformed_origin_url"),
    };
  }
  return checked;
}

/**
 * Sanitizes a user-facing or discovered video filename for safe saving.
 */
export function sanitizeVideoFilename(
  rawName: string,
  extension: string,
): string {
  const ext = extension
    .replace(/^\.+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);
  const safeExt = ext || "mp4";
  const withoutPath = rawName.split(/[\\/]/).pop() ?? "";
  const withoutExt = withoutPath.replace(/\.[a-z0-9]{1,8}$/i, "");
  let cleaned = withoutExt
    .normalize("NFKC")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip unsafe control chars from filenames
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (!cleaned || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    cleaned = "video";
  }
  return `${cleaned.slice(0, 96)}.${safeExt}`;
}

export function isProtectionBlocked(status: ProtectionStatus): boolean {
  return (
    status === "encrypted_hls" ||
    status === "dash_content_protection" ||
    status === "eme_protected" ||
    status === "platform_restricted"
  );
}

export function assertMediaDownloadAllowed(
  url: string,
  protectionStatus: ProtectionStatus,
  pageUrl?: string,
  options: UrlPolicyOptions = {},
): { ok: true; url: URL } | { ok: false; error: VideoDownloadError } {
  if (isProtectionBlocked(protectionStatus)) {
    return {
      ok: false,
      error: createVideoError("PROTECTED_MEDIA", protectionStatus),
    };
  }
  if (pageUrl) {
    try {
      const page = new URL(pageUrl);
      if (isRestrictedPlatformHost(page.hostname)) {
        return {
          ok: false,
          error: createVideoError(
            "PROTECTED_MEDIA",
            "restricted_platform_page",
          ),
        };
      }
    } catch {
      // Ignore unparseable pageUrl; media URL is still strictly checked below.
    }
  }
  return validateMediaUrl(url, options);
}
