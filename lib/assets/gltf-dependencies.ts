const ALLOWED_DEPENDENCY_EXTENSIONS = new Set([
  "bin",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "ktx2",
]);

const MAX_EXTERNAL_DEPENDENCIES = 32;
const MAX_AGGREGATE_DEPENDENCY_BYTES = 32 * 1024 * 1024;

export interface ObservedDependencyRecord {
  readonly url: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

export interface GltfDependencyResolutionResult {
  readonly ok: boolean;
  readonly derivedBlob?: Blob;
  readonly resolvedCount: number;
  readonly totalBytes: number;
  readonly missingUris: string[];
  readonly rejectedUris: { uri: string; reason: string }[];
}

/**
 * Strictly resolves a glTF buffer or image URI against the verified model URL.
 * Rejects unsupported schemes, credential-bearing URLs, and path traversal
 * attempts that escape the origin or contain raw traversal segments.
 */
export function resolveSafeGltfDependencyUrl(
  modelUrl: string,
  rawUri: string,
): { url: string; extension: string } | { error: string } {
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.length > 4096) {
    return { error: "invalid_uri" };
  }
  if (/^data:/i.test(trimmed)) {
    return { error: "inline_data_uri" };
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return { error: "unsafe_uri_characters" };
    }
  }
  let base: URL;
  try {
    base = new URL(modelUrl);
  } catch {
    return { error: "invalid_model_url" };
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return { error: "unsupported_model_scheme" };
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, base);
  } catch {
    return { error: "unparseable_uri" };
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    return { error: "unsupported_scheme" };
  }
  if (resolved.username || resolved.password) {
    return { error: "credential_bearing_url" };
  }
  // Reject explicit directory traversal above the model's directory when crossing origins
  if (resolved.origin !== base.origin && trimmed.includes("..")) {
    return { error: "cross_origin_traversal" };
  }
  const ext = resolved.pathname.split(".").pop()?.toLowerCase() ?? "";
  if (!ALLOWED_DEPENDENCY_EXTENSIONS.has(ext)) {
    return { error: "unsupported_dependency_extension" };
  }
  return { url: resolved.href, extension: ext };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const stride = 8192;
  for (let i = 0; i < bytes.length; i += stride) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + stride));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

function canonicalDependencyMime(extension: string): string {
  switch (extension) {
    case "bin":
      return "application/octet-stream";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "ktx2":
      return "image/ktx2";
    default:
      return "application/octet-stream";
  }
}

/**
 * Builds an immutable self-contained glTF Blob by resolving external buffer
 * and image URIs strictly against observed, already-acquired local dependency
 * bytes from the current document context. Never fetches from the network.
 */
export function bundleObservedGltfDependencies(
  modelUrl: string,
  gltfJsonBytes: Uint8Array,
  observedByUrl: ReadonlyMap<string, ObservedDependencyRecord>,
  maxTotalBytes = MAX_AGGREGATE_DEPENDENCY_BYTES,
): GltfDependencyResolutionResult {
  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(gltfJsonBytes),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        resolvedCount: 0,
        totalBytes: gltfJsonBytes.byteLength,
        missingUris: [],
        rejectedUris: [{ uri: modelUrl, reason: "invalid_gltf_json" }],
      };
    }
    doc = structuredClone(parsed) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      resolvedCount: 0,
      totalBytes: gltfJsonBytes.byteLength,
      missingUris: [],
      rejectedUris: [{ uri: modelUrl, reason: "invalid_gltf_json" }],
    };
  }

  const missingUris: string[] = [];
  const rejectedUris: { uri: string; reason: string }[] = [];
  let resolvedCount = 0;
  let totalBytes = gltfJsonBytes.byteLength;

  const processArray = (items: unknown, kind: "buffer" | "image") => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (typeof record.uri !== "string") continue;
      if (/^data:/i.test(record.uri.trim())) continue;

      if (resolvedCount >= MAX_EXTERNAL_DEPENDENCIES) {
        rejectedUris.push({
          uri: record.uri,
          reason: "dependency_count_exceeded",
        });
        continue;
      }

      const resolved = resolveSafeGltfDependencyUrl(modelUrl, record.uri);
      if ("error" in resolved) {
        rejectedUris.push({ uri: record.uri, reason: resolved.error });
        continue;
      }

      if (kind === "buffer" && resolved.extension !== "bin") {
        rejectedUris.push({
          uri: record.uri,
          reason: "unexpected_buffer_extension",
        });
        continue;
      }
      if (kind === "image" && resolved.extension === "bin") {
        rejectedUris.push({
          uri: record.uri,
          reason: "unexpected_image_extension",
        });
        continue;
      }

      const observed = observedByUrl.get(resolved.url);
      if (!observed) {
        missingUris.push(record.uri);
        continue;
      }

      totalBytes += observed.bytes.byteLength;
      if (totalBytes > maxTotalBytes) {
        rejectedUris.push({
          uri: record.uri,
          reason: "aggregate_budget_exceeded",
        });
        continue;
      }

      const mime = canonicalDependencyMime(resolved.extension);
      record.uri = `data:${mime};base64,${bytesToBase64(observed.bytes)}`;
      if (kind === "image" && !record.mimeType) {
        record.mimeType = mime;
      }
      resolvedCount++;
    }
  };

  processArray(doc.buffers, "buffer");
  processArray(doc.images, "image");

  if (missingUris.length > 0 || rejectedUris.length > 0) {
    return {
      ok: false,
      resolvedCount,
      totalBytes,
      missingUris,
      rejectedUris,
    };
  }

  const encoded = new TextEncoder().encode(JSON.stringify(doc));
  return {
    ok: true,
    derivedBlob: new Blob([encoded], { type: "model/gltf+json" }),
    resolvedCount,
    totalBytes,
    missingUris: [],
    rejectedUris: [],
  };
}
