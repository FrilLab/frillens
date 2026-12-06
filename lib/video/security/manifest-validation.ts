import { DEFAULT_VIDEO_BUDGET } from "./media-policy";

export interface ManifestValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateHlsManifestText(
  text: string,
  maxBytes = DEFAULT_VIDEO_BUDGET.maxManifestBytes,
): ManifestValidationResult {
  if (typeof text !== "string" || !text.trim()) {
    return { valid: false, reason: "empty_manifest" };
  }
  if (text.length > maxBytes) {
    return { valid: false, reason: "manifest_size_exceeded" };
  }
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed.startsWith("#EXTM3U")) {
    return { valid: false, reason: "missing_extm3u_header" };
  }
  return { valid: true };
}

export function validateDashManifestText(
  text: string,
  maxBytes = DEFAULT_VIDEO_BUDGET.maxManifestBytes,
): ManifestValidationResult {
  if (typeof text !== "string" || !text.trim()) {
    return { valid: false, reason: "empty_manifest" };
  }
  if (text.length > maxBytes) {
    return { valid: false, reason: "manifest_size_exceeded" };
  }
  // Reject DOCTYPE / ENTITY declarations to prevent XXE and billion-laughs expansion.
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    return { valid: false, reason: "xml_entity_or_doctype_forbidden" };
  }
  if (!/<MPD\b/i.test(text)) {
    return { valid: false, reason: "missing_mpd_root" };
  }
  return { valid: true };
}

/**
 * Resolves a manifest-relative URL against the manifest's actual URL,
 * enforcing HTTP(S) schemes and preventing credential leakage.
 */
export function resolveManifestUrl(
  reference: string,
  baseUrl: string,
): string | null {
  const trimmed = reference.trim();
  if (!trimmed || trimmed.length > 8192) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    if (resolved.username || resolved.password) {
      return null;
    }
    resolved.hash = "";
    return resolved.href;
  } catch {
    return null;
  }
}
