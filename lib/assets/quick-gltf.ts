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

function matchesExpectedMagic(ext: string, bytes: Uint8Array): boolean {
  if (ext === "bin") return bytes.byteLength > 0;
  if (ext === "png") {
    return (
      bytes.byteLength >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (ext === "jpg" || ext === "jpeg") {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
  }
  if (ext === "webp") {
    return (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  if (ext === "ktx2") {
    return (
      bytes.byteLength >= 12 &&
      bytes[0] === 0xab &&
      bytes[1] === 0x4b &&
      bytes[2] === 0x54 &&
      bytes[3] === 0x58
    );
  }
  return false;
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
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const headerLen = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(headerLen) && headerLen > maxBytes) {
    await response.body.cancel().catch(() => {});
    return null;
  }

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
 * .gltf model into a derived render-only Blob strictly from URLs present in
 * the active document's observed-resource inventory.
 *
 * Never fetches arbitrary unobserved paths, never expands host permissions,
 * accounts for Base64 expansion in the aggregate budget, and never alters the
 * original downloadable .gltf Blob.
 */
export function collectObservedUrls(
  observedHttp: ReadonlyMap<number, { url: string }>,
  sourceIdentities: ReadonlyMap<number, string>,
): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const entry of observedHttp.values()) urls.add(entry.url);
  for (const id of sourceIdentities.values()) {
    if (id.startsWith("resource:")) urls.add(id.slice("resource:".length));
    else if (id.startsWith("media:")) urls.add(id.slice("media:".length));
  }
  return urls;
}

export async function resolveQuickGltfRenderBlob(
  originalBlob: Blob,
  modelUrl: string | null | undefined,
  activeOrigin: string | null | undefined,
  observedUrls: ReadonlySet<string> | null | undefined,
  signal?: AbortSignal,
  verifyDocumentScope?: () => Promise<void>,
): Promise<Blob> {
  if (
    !modelUrl ||
    !activeOrigin ||
    !observedUrls ||
    observedUrls.size === 0 ||
    originalBlob.size > MAX_GLTF_JSON_BYTES
  ) {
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
  // Account for ~4/3 Base64 expansion + JSON overhead in derived self-contained Blob.
  let remainingEncodedBudget = MAX_AGGREGATE_BYTES - gltfBytes.byteLength;

  for (const rawUri of rawUris) {
    signal?.throwIfAborted();
    const resolved = resolveSafeGltfDependencyUrl(modelUrl, rawUri);
    if ("error" in resolved) continue;
    if (observedByUrl.has(resolved.url)) continue;

    // Require BOTH same-origin AND explicit presence in the document's observed-resource inventory.
    let depOrigin: string;
    try {
      depOrigin = new URL(resolved.url).origin;
    } catch {
      continue;
    }
    if (depOrigin !== activeOrigin || !observedUrls.has(resolved.url)) {
      continue;
    }

    const maxRawForBudget = Math.floor((remainingEncodedBudget * 3) / 4);
    const perDepBudget = Math.min(MAX_MODEL_BYTES, maxRawForBudget);
    if (perDepBudget <= 0) break;

    try {
      await verifyDocumentScope?.();
      const bytes = await fetchBoundedDependency(
        resolved.url,
        perDepBudget,
        signal,
      );
      if (!bytes || !matchesExpectedMagic(resolved.extension, bytes)) continue;
      await verifyDocumentScope?.();

      const encodedCost = Math.ceil((bytes.byteLength * 4) / 3) + 64;
      if (encodedCost > remainingEncodedBudget) break;
      remainingEncodedBudget -= encodedCost;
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
