import type { ProtectionStatus } from "../../../types/video";
import { isRestrictedPlatformHost } from "./media-policy";

export interface ProtectionEvidence {
  url?: string | undefined;
  pageUrl?: string | undefined;
  hasMediaKeys?: boolean | undefined;
  encryptedEventSeen?: boolean | undefined;
  hlsEncryptionMethod?: string | undefined;
  dashContentProtectionSchemes?: string[] | undefined;
  mp4Boxes?: Uint8Array | undefined;
}

export interface ProtectionAssessment {
  status: ProtectionStatus;
  blocked: boolean;
  reason?: string;
}

const KNOWN_DRM_SCHEMES = [
  "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed", // Widevine
  "9a04f079-9840-4286-ab92-e65be0885f95", // PlayReady
  "94ce86fb-07ff-4f43-adb8-93d2fa968ca2", // FairPlay
  "1077efec-c0b2-4d02-ace3-3c1e52e2fb4b", // Common PSSH / ClearKey
  "urn:mpeg:dash:mp4protection:2011",
];

/**
 * Inspects ISO BMFF bytes for protection boxes (pssh, sinf, tenc, encv, enca).
 */
export function hasMp4ProtectionBoxes(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scanLimit = Math.min(bytes.length, 512 * 1024);
  let offset = 0;
  let boxes = 0;
  while (offset + 8 <= scanLimit && boxes < 2048) {
    const rawSize = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    if (
      type === "pssh" ||
      type === "sinf" ||
      type === "tenc" ||
      type === "senc" ||
      type === "encv" ||
      type === "enca"
    ) {
      return true;
    }
    const headerSize = rawSize === 1 ? 16 : 8;
    if (offset + headerSize > scanLimit) break;
    const size =
      rawSize === 1
        ? Number(view.getBigUint64(offset + 8))
        : rawSize === 0
          ? scanLimit - offset
          : rawSize;
    if (!Number.isSafeInteger(size) || size < headerSize) break;
    // Descend into container boxes where protection boxes reside.
    if (
      type === "moov" ||
      type === "trak" ||
      type === "mdia" ||
      type === "minf" ||
      type === "stbl" ||
      type === "moof" ||
      type === "traf" ||
      type === "schi" ||
      type === "udta" ||
      type === "edts"
    ) {
      offset += headerSize;
    } else if (type === "meta") {
      // FullBox meta has 4-byte version/flags before child boxes.
      offset += headerSize + 4;
    } else if (type === "stsd") {
      // stsd has 4-byte version/flags + 4-byte entry_count before child boxes
      offset += headerSize + 8;
    } else {
      offset += size;
    }
    boxes++;
  }
  return false;
}

/**
 * Evaluates reliable evidence to determine whether media is protected or restricted.
 */
export function detectProtectedMedia(
  evidence: ProtectionEvidence,
): ProtectionAssessment {
  for (const raw of [evidence.pageUrl, evidence.url]) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (isRestrictedPlatformHost(parsed.hostname)) {
        return {
          status: "platform_restricted",
          blocked: true,
          reason: `restricted_host:${parsed.hostname}`,
        };
      }
    } catch {
      // Ignore invalid URL here; URL policy validates separately.
    }
  }

  if (evidence.hasMediaKeys || evidence.encryptedEventSeen) {
    return {
      status: "eme_protected",
      blocked: true,
      reason: "eme_media_keys_or_encrypted_event",
    };
  }

  if (
    evidence.hlsEncryptionMethod &&
    evidence.hlsEncryptionMethod.toUpperCase() !== "NONE"
  ) {
    return {
      status: "encrypted_hls",
      blocked: true,
      reason: `hls_encryption:${evidence.hlsEncryptionMethod.toUpperCase()}`,
    };
  }

  if (evidence.dashContentProtectionSchemes?.length) {
    const matched = evidence.dashContentProtectionSchemes.find((scheme) => {
      const lower = scheme.toLowerCase();
      return (
        KNOWN_DRM_SCHEMES.some((known) => lower.includes(known)) ||
        lower.includes("drm") ||
        lower.includes("cenc") ||
        lower.includes("protection")
      );
    });
    return {
      status: "dash_content_protection",
      blocked: true,
      reason: matched
        ? `dash_drm:${matched.slice(0, 80)}`
        : "dash_content_protection_present",
    };
  }

  if (evidence.mp4Boxes && hasMp4ProtectionBoxes(evidence.mp4Boxes)) {
    return {
      status: "eme_protected",
      blocked: true,
      reason: "mp4_protection_box_detected",
    };
  }

  return { status: "none", blocked: false };
}
