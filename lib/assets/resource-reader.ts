import type { AcquisitionAttempt, AssetFormat } from "../../types/asset";
import { hostPermissionPattern } from "../runtime/http-url";
import {
  advancedCardMetadata,
  inspectAdvancedAsset,
} from "./advanced-inspection";
import { base64Bytes } from "./base64";
import { inspectExtendedBytes } from "./binary-inspection";
import { classifyAssetMimeType } from "./classify";
import {
  createSvgPipelineFromBytes,
  sniffImageFormat,
  validatedImageBlob,
} from "./content";
import { extendedFormat } from "./extended-formats";
import { decodeDataImage, imageFormat } from "./local";
import { isMediaFile } from "./media";
import { validatedMediaBlob } from "./media-processing";
import { modelFormat } from "./model-container";
import {
  isAmbiguousImageMime,
  MAX_ASSET_BYTES,
  MAX_MEDIA_BYTES,
  maxBytesForFormat,
} from "./resource";
import { type SvgPipelineResult, SvgStageError } from "./svg/types";

// Bundled as a self-contained injected function. In Quick Mode it runs in the
// isolated world for the observed document, or directly in the extension page
// after checking an exact host grant. Do not add closure dependencies.
export async function readObservedResource(
  targetUrl: string,
  maxBytes: number,
  expectedOrigin: string,
  external: boolean,
  signal?: AbortSignal | null,
  modelReference = false,
) {
  try {
    const parsed = new URL(targetUrl);
    const isBlob = parsed.protocol === "blob:";
    if (location.origin !== expectedOrigin) {
      return { failed: true, reason: "document_changed" };
    }
    const allowedOrigin = isBlob
      ? parsed.origin === location.origin
      : ["http:", "https:"].includes(parsed.protocol) &&
        !parsed.username &&
        !parsed.password &&
        (parsed.origin === location.origin || external);
    if (!allowedOrigin) return { failed: true, reason: "origin_not_allowed" };

    const hasModelReference = () => {
      const elements = document.getElementsByTagName("model-viewer");
      for (let i = 0; i < Math.min(elements.length, 3000); i++) {
        const element = elements[i];
        if (
          element?.namespaceURI === "http://www.w3.org/1999/xhtml" &&
          element.getAttribute("src")?.trim() === targetUrl
        )
          return true;
      }
      return false;
    };
    if (modelReference && (!isBlob || !hasModelReference()))
      return { failed: true, reason: "resource_read_failed" };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await fetch(targetUrl, {
        credentials: "omit",
        mode: "cors",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        cache: isBlob ? "default" : "force-cache",
        signal: controller.signal,
      });
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
      ) {
        return {
          failed: true,
          reason: "redirect_requires_observed_destination",
        };
      }
      if (
        !response.ok ||
        response.status === 206 ||
        response.headers.has("content-range")
      ) {
        await response.body?.cancel().catch(() => {});
        return {
          failed: true,
          reason: `http_status_${response.status}`,
          status: response.status,
        };
      }
      if (!response.body) {
        return { failed: true, reason: "missing_response_body" };
      }
      const mime = response.headers.get("content-type") || "";
      if (
        !(modelReference && /^application\/json(?:;|$)/i.test(mime.trim())) &&
        /^(?:text\/html|application\/(?:xhtml\+xml|json|javascript)|text\/javascript)(?:;|$)/i.test(
          mime.trim(),
        )
      ) {
        await response.body.cancel().catch(() => {});
        return { failed: true, reason: "mime", mime, status: response.status };
      }
      const length = Number(response.headers.get("content-length"));
      if (Number.isFinite(length) && length > maxBytes) {
        await response.body.cancel().catch(() => {});
        return {
          failed: true,
          reason: "oversize",
          mime,
          status: response.status,
          observedSize: length,
        };
      }
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > maxBytes) return { failed: true, reason: "oversize" };
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      // Fetch yields decoded bytes. Content-Length describes those bytes only
      // for identity responses, and a missing header supplies no size evidence.
      const encoding = response.headers.get("content-encoding");
      if (
        parsed.origin === location.origin &&
        response.headers.has("content-length") &&
        (!encoding || encoding.toLowerCase() === "identity") &&
        Number.isSafeInteger(length) &&
        size !== length
      )
        return { failed: true, reason: "resource_read_failed" };
      if (modelReference && !hasModelReference())
        return { failed: true, reason: "resource_read_failed" };
      let binary = "";
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += 8192) {
          binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
        }
      }
      return { mime, body: btoa(binary), status: response.status, size };
    } catch {
      return {
        failed: true,
        reason: controller.signal.aborted
          ? "request_timeout"
          : "fetch_failed_or_blocked",
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  } catch {
    return { failed: true, reason: "resource_read_failed" };
  }
}

function decodeBase64Body(
  body: string,
  maxBytes: number,
): Uint8Array<ArrayBuffer> {
  if (body.length > Math.ceil(maxBytes / 3) * 4) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "base64_oversize",
    );
  }
  let binary: Uint8Array<ArrayBuffer>;
  try {
    binary = base64Bytes(body);
  } catch {
    throw new SvgStageError(
      "invalid",
      "decoding",
      "invalid_svg",
      "invalid_base64",
    );
  }
  if (binary.length === 0) {
    throw new SvgStageError(
      "unavailable",
      "response_availability",
      "source_unavailable",
      "empty_response",
    );
  }
  if (binary.length > maxBytes) {
    throw new SvgStageError(
      "oversize",
      "decoding",
      "size_limit_exceeded",
      "decoded_oversize",
    );
  }
  return binary;
}

export function processFetchedResult(
  data: {
    mime?: unknown;
    body?: unknown;
    reason?: unknown;
  },
  kind: "image" | "media" = "image",
): { blob: Blob; svg?: SvgPipelineResult } {
  if (data?.reason === "oversize") {
    throw new SvgStageError(
      "oversize",
      "response_availability",
      "size_limit_exceeded",
      "response_oversize",
    );
  }
  if (data.reason === "mime") {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "unsupported_mime",
    );
  }
  if (typeof data?.body !== "string") {
    const reason =
      typeof data.reason === "string" &&
      (/^http_status_[1-5]\d{2}$/.test(data.reason) ||
        [
          "document_changed",
          "origin_not_allowed",
          "request_timeout",
          "fetch_failed_or_blocked",
          "resource_read_failed",
          "redirect_requires_observed_destination",
          "permission_revoked",
        ].includes(data.reason))
        ? data.reason
        : "missing_response_body";
    const status = /^http_status_(401|403|404|410|451)$/.test(reason)
      ? "export_restricted"
      : "source_unavailable";
    const stage =
      reason === "permission_revoked"
        ? "permission_check"
        : reason === "missing_response_body"
          ? "response_availability"
          : "network_acquisition";
    throw new SvgStageError("unavailable", stage, status, reason);
  }
  const mime = typeof data.mime === "string" ? data.mime : "";
  if (kind === "media") {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "export_restricted",
      "unrecognized_media_type",
    );
  }
  const mimeFmt = imageFormat(mime);
  if (!mimeFmt && !isAmbiguousImageMime(mime)) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      /^image\//i.test(mime.trim())
        ? "unsupported_image_format"
        : "unsupported_mime",
    );
  }
  const bytes = decodeBase64Body(data.body, MAX_ASSET_BYTES);
  const sniffed = sniffImageFormat(bytes);
  const fmt = mimeFmt ?? sniffed;
  if (!fmt) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "unrecognized_image_format",
    );
  }
  return validateImageBytes(bytes, fmt);
}

export function readDataImage(url: string) {
  const { bytes, format } = decodeDataImage(url);
  return validateImageBytes(bytes, format);
}

function validateImageBytes(
  bytes: Uint8Array<ArrayBuffer>,
  fmt: NonNullable<ReturnType<typeof imageFormat>>,
): { blob: Blob; svg?: SvgPipelineResult } {
  if (fmt === "svg") {
    const svg = createSvgPipelineFromBytes(bytes, MAX_ASSET_BYTES);
    return { blob: svg.previewBlob, svg };
  }
  return { blob: validatedImageBlob(bytes, fmt) };
}

export function describeRead(
  strategy: AcquisitionAttempt["strategy"],
  outcome: AcquisitionAttempt["outcome"],
  data?: { mime?: unknown; status?: unknown; size?: unknown },
  permission?: AcquisitionAttempt["permission"],
): AcquisitionAttempt {
  const type =
    typeof data?.mime === "string"
      ? data.mime.slice(0, 128).split(";", 1)[0]?.trim().toLowerCase()
      : null;
  const httpStatus =
    typeof data?.status === "number" &&
    Number.isInteger(data.status) &&
    data.status >= 100 &&
    data.status <= 599
      ? data.status
      : null;
  const bytes =
    typeof data?.size === "number" &&
    Number.isInteger(data.size) &&
    data.size >= 0 &&
    data.size <= MAX_MEDIA_BYTES
      ? data.size
      : null;
  return {
    strategy,
    outcome,
    ...(permission ? { permission } : {}),
    ...(httpStatus ? { httpStatus } : {}),
    ...(type && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)
      ? { mime: type }
      : {}),
    ...(bytes !== null ? { bytes } : {}),
  };
}

export async function hasHostPermission(pattern: string): Promise<boolean> {
  return (
    typeof chrome.permissions?.contains === "function" &&
    (await chrome.permissions
      .contains({ origins: [pattern] })
      .catch(() => false))
  );
}

// The callers hold current-document observation evidence for this URL.
export async function readAuthorizedImage(
  url: string,
  pattern: string,
  signal: AbortSignal,
  report?: (attempt: AcquisitionAttempt) => void,
) {
  if (
    signal.aborted ||
    hostPermissionPattern(url) !== pattern ||
    !(await hasHostPermission(pattern)) ||
    signal.aborted
  ) {
    report?.(describeRead("extension_host", "rejected", undefined, "revoked"));
    return processFetchedResult({ reason: "permission_revoked" });
  }
  const data = await readObservedResource(
    url,
    MAX_ASSET_BYTES,
    location.origin,
    true,
    signal,
  );
  if (signal.aborted || !(await hasHostPermission(pattern))) {
    report?.(describeRead("extension_host", "rejected", undefined, "revoked"));
    return processFetchedResult({ reason: "permission_revoked" });
  }
  try {
    const result = processFetchedResult(data);
    report?.(describeRead("extension_host", "available", data, "granted"));
    return result;
  } catch (error) {
    report?.(
      describeRead(
        "extension_host",
        data.body ? "rejected" : "unavailable",
        data,
        "granted",
      ),
    );
    throw error;
  }
}

/** Metadata-only read of a previously observed, user-visible media URL. */
export async function readObservedMediaMetadata(
  targetUrl: string,
  expectedOrigin: string,
  external: boolean,
) {
  try {
    const url = new URL(targetUrl);
    if (
      location.origin !== expectedOrigin ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      (!external && url.origin !== expectedOrigin)
    )
      return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url.href, {
        method: "HEAD",
        credentials: "omit",
        mode: "cors",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      if (response.status !== 200) return null;
      const mime = response.headers.get("content-type") ?? "";
      const size = Number(response.headers.get("content-length"));
      return /^(?:video|audio)\//i.test(mime) &&
        Number.isSafeInteger(size) &&
        size > 0
        ? { size, mime }
        : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export async function processObservedBlobModel(
  data: Parameters<typeof processFetchedResult>[0],
  limit: number,
  signal: AbortSignal,
) {
  if (typeof data.body !== "string" || data.reason)
    return processFetchedResult(data);
  const bytes = decodeBase64Body(data.body, limit);
  const mime =
    typeof data.mime === "string"
      ? (data.mime.split(";", 1)[0]?.trim().toLowerCase() ?? "")
      : "";
  const glb =
    bytes[0] === 0x67 &&
    bytes[1] === 0x6c &&
    bytes[2] === 0x54 &&
    bytes[3] === 0x46;
  const format = glb ? "glb" : "gltf";
  const declared = modelFormat(mime);
  if (
    (declared && declared !== format) ||
    (!declared &&
      mime !== "" &&
      mime !== "application/octet-stream" &&
      !(mime === "application/json" && format === "gltf"))
  ) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "export_restricted",
      declared || mime === "application/json"
        ? "signature_mismatch"
        : "unexpected_mime",
    );
  }
  const blob = new Blob([bytes], {
    type: glb ? "model/gltf-binary" : "model/gltf+json",
  });
  const inspected = await inspectAdvancedAsset(blob, format, signal);
  const metadata = advancedCardMetadata(inspected);
  return {
    blob,
    ...(metadata ? { advancedMetadata: metadata } : {}),
    ...(inspected.kind === "model" ? { modelPreview: inspected } : {}),
  };
}

/** Use the existing bounded acquisition path; only extended formats need async detection. */
export async function processObservedResult(
  data: Parameters<typeof processFetchedResult>[0],
  format: AssetFormat,
  kind: "image" | "media" = "image",
  signal?: AbortSignal,
): Promise<ReturnType<typeof processFetchedResult>> {
  const extended = extendedFormat(format);
  if (typeof data.body !== "string" || data.reason)
    return processFetchedResult(data, kind);
  if (!extended) {
    if (kind === "media") {
      const declared = classifyAssetMimeType(
        typeof data.mime === "string" ? data.mime : "",
      )?.format;
      if (declared && isMediaFile(declared))
        return {
          blob: await validatedMediaBlob(
            decodeBase64Body(data.body, MAX_MEDIA_BYTES),
            declared,
            signal,
          ),
        };
    }
    return processFetchedResult(data, kind);
  }
  const mime = typeof data.mime === "string" ? data.mime : "";
  const declared = classifyAssetMimeType(mime);
  if (
    (!declared || declared.category !== extended.category) &&
    !isAmbiguousImageMime(mime)
  ) {
    throw new SvgStageError(
      "unsupported",
      "mime_classification",
      "invalid_svg",
      "unsupported_mime",
    );
  }
  return {
    blob: await inspectExtendedBytes(
      decodeBase64Body(data.body, maxBytesForFormat(format)),
      format,
    ),
  };
}
