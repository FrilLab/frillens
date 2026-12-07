import { MAX_GLB_CONTAINER_BYTES, MAX_GLB_JSON_BYTES } from "../wasm/glb";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES } from "./binary-source";

export interface GlbRangeSample {
  size: number;
  prefix: Uint8Array;
  headers: Uint8Array[];
  json: Uint8Array;
  etag?: string;
  prefixOnly?: true;
}

// This function is injected into the observed document's isolated world.
export async function fetchObservedGlbRange(
  url: string,
  origin: string,
  start: number,
  length: number,
  expectedTag: string | null,
) {
  const parsed = new URL(url);
  if (
    location.origin !== origin ||
    parsed.origin !== origin ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 1024 * 1024
  )
    return null;
  const end = start + length - 1;
  const response = await fetch(url, {
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(7500),
    headers: {
      Range: `bytes=${start}-${end}`,
      ...(expectedTag ? { "If-Match": expectedTag } : {}),
    },
  });
  const tag = response.headers.get("etag");
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const encoding = response.headers.get("content-encoding")?.toLowerCase();
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    response.headers.get("content-range") ?? "",
  );
  const total = Number(range?.[3]);
  if (
    response.status !== 206 ||
    !range ||
    Number(range[1]) !== start ||
    Number(range[2]) !== end ||
    !Number.isSafeInteger(total) ||
    total <= end ||
    !tag ||
    !/^"[\x21\x23-\x7e]{1,126}"$/.test(tag) ||
    (expectedTag && tag !== expectedTag) ||
    (encoding && encoding !== "identity") ||
    (type !== "model/gltf-binary" && type !== "application/octet-stream") ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(length);
  let used = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > length - used) return null;
      bytes.set(part.value, used);
      used += part.value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (used !== length) return null;
  let binary = "";
  for (let offset = 0; offset < length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return { tag, total, body: btoa(binary) };
}

type RangeReply = Awaited<ReturnType<typeof fetchObservedGlbRange>>;

export async function sampleGlbRanges(
  fetchRange: (
    start: number,
    length: number,
    tag: string | null,
  ) => Promise<RangeReply>,
  signal: AbortSignal,
): Promise<GlbRangeSample> {
  let tag: string | null = null;
  let size = 0;
  async function read(offset: number, length: number) {
    signal.throwIfAborted();
    const part = await fetchRange(offset, length, tag);
    signal.throwIfAborted();
    if (
      !part ||
      !/^"[\x21\x23-\x7e]{1,126}"$/.test(part.tag) ||
      !Number.isSafeInteger(part.total) ||
      part.total > MAX_GLB_CONTAINER_BYTES ||
      part.total < offset + length ||
      (tag && (part.tag !== tag || part.total !== size)) ||
      part.body.length > Math.ceil(length / 3) * 4
    )
      throw new Error("GLB range unavailable");
    tag = part.tag;
    size = part.total;
    const bytes = base64Bytes(part.body);
    if (bytes.length !== length) throw new Error("GLB short range");
    return bytes;
  }

  const prefix = await read(0, 12);
  const view = new DataView(prefix.buffer);
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== size
  )
    throw new Error("GLB header");
  const headers: Uint8Array[] = [];
  let jsonLength = 0;
  for (let offset = 12; offset < size; ) {
    if (headers.length >= 32 || size - offset < 8)
      throw new Error("GLB layout budget");
    const header = await read(offset, 8);
    const length = new DataView(header.buffer).getUint32(0, true);
    if (offset === 12) jsonLength = length;
    headers.push(header);
    offset += 8 + length;
    if (offset > size || length % 4) throw new Error("GLB layout");
  }
  if (jsonLength === 0 || jsonLength > MAX_GLB_JSON_BYTES)
    throw new Error("GLB JSON budget");
  const json = new Uint8Array(jsonLength);
  for (let offset = 0; offset < jsonLength; offset += BINARY_CHUNK_BYTES)
    json.set(
      await read(
        20 + offset,
        Math.min(BINARY_CHUNK_BYTES, jsonLength - offset),
      ),
      offset,
    );
  return { size, prefix, headers, json, ...(tag ? { etag: tag } : {}) };
}

// Serialized into the same isolated document as the range reader. The
// remainder is cancelled as soon as the bounded JSON chunk is available.
export async function fetchObservedGlbPrefix(
  url: string,
  origin: string,
  maxBytes: number,
  maxJson: number,
) {
  const parsed = new URL(url);
  if (
    location.origin !== origin ||
    parsed.origin !== origin ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  )
    return null;
  const response = await fetch(url, {
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(7500),
  });
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const encoding = response.headers.get("content-encoding")?.toLowerCase();
  const declared = response.headers.get("content-length");
  if (
    response.status !== 200 ||
    (type !== "model/gltf-binary" && type !== "application/octet-stream") ||
    (encoding && encoding !== "identity") ||
    (declared !== null && !/^\d+$/.test(declared)) ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {});
    return null;
  }

  const reader = response.body.getReader({ mode: "byob" });
  async function read(count: number) {
    const bytes = new Uint8Array(count);
    let used = 0;
    while (used < count) {
      const part = await reader.read(
        new Uint8Array(Math.min(count - used, 1024 * 1024)),
      );
      if (part.done || !part.value?.length) return null;
      bytes.set(part.value, used);
      used += part.value.length;
    }
    return bytes;
  }
  function encode(bytes: Uint8Array) {
    let binary = "";
    for (let start = 0; start < bytes.length; start += 8192)
      binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    return btoa(binary);
  }
  try {
    const lead = await read(20);
    if (!lead) return null;
    const view = new DataView(lead.buffer);
    const size = view.getUint32(8, true);
    const length = view.getUint32(12, true);
    if (
      view.getUint32(0, true) !== 0x46546c67 ||
      view.getUint32(4, true) !== 2 ||
      view.getUint32(16, true) !== 0x4e4f534a ||
      size > maxBytes ||
      (declared !== null && Number(declared) !== size) ||
      length === 0 ||
      length % 4 ||
      length > maxJson ||
      length > size - 20
    )
      return null;
    const json = await read(length);
    if (!json) return null;
    return {
      size,
      prefix: encode(lead.subarray(0, 12)),
      header: encode(lead.subarray(12)),
      json: encode(json),
    };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function parseGlbPrefix(
  reply: Awaited<ReturnType<typeof fetchObservedGlbPrefix>>,
): GlbRangeSample {
  if (
    !reply ||
    typeof reply.prefix !== "string" ||
    reply.prefix.length !== 16 ||
    typeof reply.header !== "string" ||
    reply.header.length !== 12 ||
    typeof reply.json !== "string" ||
    reply.json.length > Math.ceil(MAX_GLB_JSON_BYTES / 3) * 4
  )
    throw new Error("GLB prefix unavailable");
  return {
    size: reply.size,
    prefix: base64Bytes(reply.prefix),
    headers: [base64Bytes(reply.header)],
    json: base64Bytes(reply.json),
    prefixOnly: true,
  };
}

const MAX_GEOMETRY_THUMBNAIL_BYTES = 12 * 1024 * 1024;
const MAX_GEOMETRY_RANGE_REQUESTS = 16;
const COALESCE_GAP_BYTES = 64 * 1024;

function asObj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface GlbGeometryThumbnailResult {
  blob: Blob;
  sample: GlbRangeSample;
  sourceBytes: number;
  fetchedBytes: number;
}

/**
 * Selectively acquires only geometry bufferViews (excluding embedded image
 * textures) from a large same-origin GLB via ETag-pinned HTTP Range requests
 * and assembles a compact, self-contained geometry-only GLB for thumbnail
 * rendering. Preserves all same-origin, ETag, Content-Range, and budget checks.
 */
export async function acquireGlbGeometryThumbnail(
  fetchRange: (
    start: number,
    length: number,
    tag: string | null,
  ) => Promise<RangeReply>,
  signal: AbortSignal,
  maxGeometryBytes = MAX_GEOMETRY_THUMBNAIL_BYTES,
): Promise<GlbGeometryThumbnailResult> {
  const sample = await sampleGlbRanges(fetchRange, signal);
  const tag = sample.etag ?? null;
  if (!tag) throw new Error("GLB range unavailable");

  // Locate the BIN\0 chunk offset and length from validated chunk headers.
  let offset = 12;
  let binDataOffset = -1;
  let binDataLength = 0;
  for (const header of sample.headers) {
    const view = new DataView(
      header.buffer,
      header.byteOffset,
      header.byteLength,
    );
    const length = view.getUint32(0, true);
    const type = view.getUint32(4, true);
    if (type === 0x004e4942) {
      binDataOffset = offset + 8;
      binDataLength = length;
      break;
    }
    offset += 8 + length;
  }
  if (binDataOffset < 0 || binDataLength <= 0) {
    throw new Error("GLB binary chunk unavailable");
  }

  const text = new TextDecoder("utf-8", { fatal: true }).decode(sample.json);
  const model = asObj(JSON.parse(text));
  if (asObj(model.asset).version !== "2.0") {
    throw new Error("unsupported glTF version");
  }
  const buffers = asArr(model.buffers);
  const bufferViews = asArr(model.bufferViews);
  const accessors = asArr(model.accessors);
  const meshes = asArr(model.meshes);
  const skins = asArr(model.skins);

  if (buffers.length === 0 || asObj(buffers[0]).uri !== undefined) {
    throw new Error("GLB external buffer unsupported");
  }

  // Collect only geometry-related bufferView indices (never images[]).
  const neededAccessors = new Set<number>();
  const neededViews = new Set<number>();

  for (const rawMesh of meshes) {
    for (const rawPrim of asArr(asObj(rawMesh).primitives)) {
      const prim = asObj(rawPrim);
      if (isNonNegInt(prim.indices)) neededAccessors.add(prim.indices);
      for (const accIdx of Object.values(asObj(prim.attributes))) {
        if (isNonNegInt(accIdx)) neededAccessors.add(accIdx);
      }
      for (const rawTarget of asArr(prim.targets)) {
        for (const accIdx of Object.values(asObj(rawTarget))) {
          if (isNonNegInt(accIdx)) neededAccessors.add(accIdx);
        }
      }
      const draco = asObj(asObj(prim.extensions).KHR_draco_mesh_compression);
      if (isNonNegInt(draco.bufferView)) neededViews.add(draco.bufferView);
    }
  }
  for (const rawSkin of skins) {
    const ibm = asObj(rawSkin).inverseBindMatrices;
    if (isNonNegInt(ibm)) neededAccessors.add(ibm);
  }
  for (const accIdx of neededAccessors) {
    const acc = asObj(accessors[accIdx]);
    if (isNonNegInt(acc.bufferView)) neededViews.add(acc.bufferView);
    const sparse = asObj(acc.sparse);
    const sparseIdx = asObj(sparse.indices).bufferView;
    const sparseVal = asObj(sparse.values).bufferView;
    if (isNonNegInt(sparseIdx)) neededViews.add(sparseIdx);
    if (isNonNegInt(sparseVal)) neededViews.add(sparseVal);
  }

  if (neededViews.size === 0) {
    throw new Error("GLB geometry unavailable");
  }

  // Extract required byte spans within buffer 0 (handling EXT_meshopt_compression).
  interface ViewSpan {
    viewIndex: number;
    meshopt: boolean;
    start: number;
    length: number;
  }
  const spans: ViewSpan[] = [];
  for (const viewIndex of neededViews) {
    const bv = asObj(bufferViews[viewIndex]);
    const meshoptExt = asObj(asObj(bv.extensions).EXT_meshopt_compression);
    if (Object.keys(meshoptExt).length > 0) {
      const bufIdx = meshoptExt.buffer;
      const start = isNonNegInt(meshoptExt.byteOffset)
        ? meshoptExt.byteOffset
        : 0;
      const length = meshoptExt.byteLength;
      if (
        bufIdx !== 0 ||
        !isNonNegInt(length) ||
        length === 0 ||
        start + length > binDataLength
      ) {
        throw new Error("GLB meshopt range invalid");
      }
      spans.push({ viewIndex, meshopt: true, start, length });
    } else {
      const bufIdx = bv.buffer;
      const start = isNonNegInt(bv.byteOffset) ? bv.byteOffset : 0;
      const length = bv.byteLength;
      if (
        bufIdx !== 0 ||
        !isNonNegInt(length) ||
        length === 0 ||
        start + length > binDataLength
      ) {
        throw new Error("GLB bufferView range invalid");
      }
      spans.push({ viewIndex, meshopt: false, start, length });
    }
  }
  spans.sort((a, b) => a.start - b.start);

  // Coalesce nearby spans into bounded <= 1 MiB HTTP Range requests.
  interface MergedRange {
    start: number;
    end: number;
  }
  const merged: MergedRange[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      span.start <= prev.end + COALESCE_GAP_BYTES &&
      Math.max(prev.end, span.start + span.length) - prev.start <=
        BINARY_CHUNK_BYTES
    ) {
      prev.end = Math.max(prev.end, span.start + span.length);
    } else {
      merged.push({ start: span.start, end: span.start + span.length });
    }
  }

  // Split any individual merged range larger than BINARY_CHUNK_BYTES.
  const requests: MergedRange[] = [];
  let totalGeometryBytes = 0;
  for (const range of merged) {
    totalGeometryBytes += range.end - range.start;
    if (totalGeometryBytes > maxGeometryBytes) {
      throw new RangeError("GLB geometry thumbnail budget");
    }
    for (let pos = range.start; pos < range.end; pos += BINARY_CHUNK_BYTES) {
      requests.push({
        start: pos,
        end: Math.min(range.end, pos + BINARY_CHUNK_BYTES),
      });
    }
  }
  if (requests.length > MAX_GEOMETRY_RANGE_REQUESTS) {
    throw new RangeError("GLB geometry request budget");
  }

  // Fetch geometry ranges with ETag pinning.
  const fetchedChunks: Array<{ start: number; bytes: Uint8Array }> = [];
  let fetchedBytes = 12 + sample.headers.length * 8 + sample.json.length;
  for (const req of requests) {
    signal.throwIfAborted();
    const length = req.end - req.start;
    const part = await fetchRange(binDataOffset + req.start, length, tag);
    signal.throwIfAborted();
    if (
      !part ||
      part.tag !== tag ||
      part.total !== sample.size ||
      part.body.length > Math.ceil(length / 3) * 4
    ) {
      throw new Error("GLB range unavailable");
    }
    const bytes = base64Bytes(part.body);
    if (bytes.length !== length) throw new Error("GLB short range");
    fetchedChunks.push({ start: req.start, bytes });
    fetchedBytes += length;
  }

  // Pack fetched geometry spans into a compact 4-byte-aligned BIN chunk.
  let compactOffset = 0;
  const packedSegments: Array<{ offset: number; bytes: Uint8Array }> = [];
  const remappedViews = bufferViews.map((raw) => ({ ...asObj(raw) }));
  for (let i = 0; i < remappedViews.length; i++) {
    if (!neededViews.has(i)) {
      remappedViews[i] = { buffer: 0, byteOffset: 0, byteLength: 0 };
    }
  }

  for (const span of spans) {
    const destOffset = compactOffset;
    const slice = new Uint8Array(span.length);
    let copied = 0;
    for (const chunk of fetchedChunks) {
      const chunkEnd = chunk.start + chunk.bytes.length;
      const overlapStart = Math.max(span.start, chunk.start);
      const overlapEnd = Math.min(span.start + span.length, chunkEnd);
      if (overlapStart < overlapEnd) {
        slice.set(
          chunk.bytes.subarray(
            overlapStart - chunk.start,
            overlapEnd - chunk.start,
          ),
          overlapStart - span.start,
        );
        copied += overlapEnd - overlapStart;
      }
    }
    if (copied !== span.length) throw new Error("GLB geometry assembly failed");
    packedSegments.push({ offset: destOffset, bytes: slice });
    compactOffset = Math.ceil((destOffset + span.length) / 4) * 4;

    const targetView = remappedViews[span.viewIndex];
    if (targetView) {
      if (span.meshopt) {
        const exts = { ...asObj(targetView.extensions) };
        exts.EXT_meshopt_compression = {
          ...asObj(exts.EXT_meshopt_compression),
          buffer: 0,
          byteOffset: destOffset,
          byteLength: span.length,
        };
        targetView.extensions = exts;
      } else {
        targetView.buffer = 0;
        targetView.byteOffset = destOffset;
        targetView.byteLength = span.length;
      }
    }
  }

  const compactBin = new Uint8Array(compactOffset);
  for (const seg of packedSegments) {
    compactBin.set(seg.bytes, seg.offset);
  }

  // Strip textures & image references from the compact geometry-only JSON.
  const STRIPPED_EXTS = new Set(["KHR_texture_basisu", "EXT_texture_webp"]);
  const filterExts = (list: unknown) =>
    asArr(list).filter(
      (ext): ext is string =>
        typeof ext === "string" && !STRIPPED_EXTS.has(ext),
    );
  const compactMaterials = asArr(model.materials).map((raw) => {
    const mat = { ...asObj(raw) };
    delete mat.normalTexture;
    delete mat.occlusionTexture;
    delete mat.emissiveTexture;
    delete mat.extensions;
    if (
      mat.pbrMetallicRoughness &&
      typeof mat.pbrMetallicRoughness === "object"
    ) {
      const pbr = { ...asObj(mat.pbrMetallicRoughness) };
      delete pbr.baseColorTexture;
      delete pbr.metallicRoughnessTexture;
      mat.pbrMetallicRoughness = pbr;
    }
    return mat;
  });

  const compactAccessors = accessors.map((raw, idx) => {
    const acc = { ...asObj(raw) };
    if (!neededAccessors.has(idx)) {
      delete acc.bufferView;
      delete acc.byteOffset;
      delete acc.sparse;
      acc.count = 0;
    }
    return acc;
  });

  const compactModel: Record<string, unknown> = {
    ...model,
    buffers: [{ byteLength: compactBin.length }],
    bufferViews: remappedViews,
    accessors: compactAccessors,
    images: [],
    textures: [],
    animations: [],
    ...(compactMaterials.length ? { materials: compactMaterials } : {}),
  };
  if (model.extensionsUsed !== undefined) {
    compactModel.extensionsUsed = filterExts(model.extensionsUsed);
  }
  if (model.extensionsRequired !== undefined) {
    compactModel.extensionsRequired = filterExts(model.extensionsRequired);
  }

  const rawJson = new TextEncoder().encode(JSON.stringify(compactModel));
  const paddedJsonLen = Math.ceil(rawJson.length / 4) * 4;
  const totalLen = 12 + 8 + paddedJsonLen + 8 + compactBin.length;
  const glb = new Uint8Array(totalLen);
  const glbView = new DataView(glb.buffer);
  glbView.setUint32(0, 0x46546c67, true); // glTF
  glbView.setUint32(4, 2, true);
  glbView.setUint32(8, totalLen, true);
  glbView.setUint32(12, paddedJsonLen, true);
  glbView.setUint32(16, 0x4e4f534a, true); // JSON
  glb.set(rawJson, 20);
  glb.fill(0x20, 20 + rawJson.length, 20 + paddedJsonLen);
  const binHeaderPos = 20 + paddedJsonLen;
  glbView.setUint32(binHeaderPos, compactBin.length, true);
  glbView.setUint32(binHeaderPos + 4, 0x004e4942, true); // BIN\0
  glb.set(compactBin, binHeaderPos + 8);

  return {
    blob: new Blob([glb], { type: "model/gltf-binary" }),
    sample,
    sourceBytes: sample.size,
    fetchedBytes,
  };
}
