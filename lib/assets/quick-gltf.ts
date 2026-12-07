import {
  bundleObservedGltfDependencies,
  type ObservedDependencyRecord,
  resolveSafeGltfDependencyUrl,
} from "./gltf-dependencies";
import { MAX_MODEL_BYTES } from "./resource";

const MAX_GLTF_JSON_BYTES = 4 * 1024 * 1024;
const MAX_GLTF_DEPENDENCIES = 32;
const MAX_AGGREGATE_BYTES = 32 * 1024 * 1024;

function extractExternalUris(doc: Record<string, unknown>): string[] {
  const uris: string[] = [];
  for (const key of ["buffers", "images"] as const) {
    const list = doc[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const uri = (entry as Record<string, unknown>).uri;
      if (typeof uri !== "string") continue;
      const trimmed = uri.trim();
      if (!trimmed || /^data:/i.test(trimmed)) continue;
      uris.push(trimmed);
    }
  }
  return uris;
}

function mimeForExtension(ext: string): string {
  switch (ext) {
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

async function fetchBoundedDependency(
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const response = await fetch(url, {
    method: "GET",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: signal ?? null,
  });
  if (!response.ok || !response.body) return null;
  const headerLen = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(headerLen) && headerLen > maxBytes) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Resolves external relative .bin and texture URIs for an observed same-origin
 * .gltf model into a derived render-only Blob without altering the original
 * downloadable .gltf bytes or expanding host permissions.
 */
export async function resolveQuickGltfRenderBlob(
  originalBlob: Blob,
  modelUrl: string | null | undefined,
  activeOrigin: string | null | undefined,
  signal?: AbortSignal,
): Promise<Blob> {
  if (!modelUrl || !activeOrigin || originalBlob.size > MAX_GLTF_JSON_BYTES) {
    return originalBlob;
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(modelUrl);
  } catch {
    return originalBlob;
  }
  if (baseUrl.origin !== activeOrigin) return originalBlob;

  const gltfBytes = new Uint8Array(await originalBlob.arrayBuffer());
  signal?.throwIfAborted();

  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(gltfBytes),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return originalBlob;
    }
    doc = parsed as Record<string, unknown>;
  } catch {
    return originalBlob;
  }

  const rawUris = extractExternalUris(doc);
  if (rawUris.length === 0 || rawUris.length > MAX_GLTF_DEPENDENCIES) {
    return originalBlob;
  }

  const observedByUrl = new Map<string, ObservedDependencyRecord>();
  let remainingBytes = MAX_AGGREGATE_BYTES - gltfBytes.byteLength;

  for (const rawUri of rawUris) {
    signal?.throwIfAborted();
    const resolved = resolveSafeGltfDependencyUrl(modelUrl, rawUri);
    if ("error" in resolved) continue;
    if (observedByUrl.has(resolved.url)) continue;

    // Enforce strict same-origin boundary (no implicit host-permission expansion).
    let depOrigin: string;
    try {
      depOrigin = new URL(resolved.url).origin;
    } catch {
      continue;
    }
    if (depOrigin !== activeOrigin) continue;

    const perDepBudget = Math.min(MAX_MODEL_BYTES, remainingBytes);
    if (perDepBudget <= 0) break;

    try {
      const bytes = await fetchBoundedDependency(
        resolved.url,
        perDepBudget,
        signal,
      );
      if (!bytes) continue;
      remainingBytes -= bytes.byteLength;
      observedByUrl.set(resolved.url, {
        url: resolved.url,
        mime: mimeForExtension(resolved.extension),
        bytes,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  if (observedByUrl.size === 0) return originalBlob;

  const bundled = bundleObservedGltfDependencies(
    modelUrl,
    gltfBytes,
    observedByUrl,
    MAX_AGGREGATE_BYTES,
  );
  return bundled.ok && bundled.derivedBlob ? bundled.derivedBlob : originalBlob;
}
