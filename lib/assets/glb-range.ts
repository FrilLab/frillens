import { MAX_GLB_CONTAINER_BYTES, MAX_GLB_JSON_BYTES } from "../wasm/glb";
import { base64Bytes } from "./base64";
import { BINARY_CHUNK_BYTES } from "./binary-source";
import { reduceStaticPreviewGeometry } from "./glb-preview-geometry";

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
  allowExternal = false,
) {
  const parsed = new URL(url);
  if (
    location.origin !== origin ||
    (!allowExternal && parsed.origin !== origin) ||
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
    mode: parsed.origin === origin ? "same-origin" : "cors",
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
  allowExternal = false,
) {
  const parsed = new URL(url);
  if (
    location.origin !== origin ||
    (!allowExternal && parsed.origin !== origin) ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  )
    return null;
  const response = await fetch(url, {
    credentials: "omit",
    mode: parsed.origin === origin ? "same-origin" : "cors",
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
 * textures) from an admitted GLB via ETag-pinned HTTP Range requests
 * and assembles a compact, self-contained geometry-only GLB for thumbnail
 * rendering. Preserves ETag, Content-Range, origin and budget checks.
 */
export async function acquireGlbGeometryThumbnail(
  fetchRange: (
    start: number,
    length: number,
    tag: string | null,
  ) => Promise<RangeReply>,
  signal: AbortSignal,
  maxGeometryBytes = MAX_GEOMETRY_THUMBNAIL_BYTES,
  verifiedSample?: GlbRangeSample,
  options?: { local?: boolean; reduced?: boolean },
): Promise<GlbGeometryThumbnailResult> {
  const sample = verifiedSample ?? (await sampleGlbRanges(fetchRange, signal));
  signal.throwIfAborted();
  if (sample.prefixOnly) throw new Error("GLB range unavailable");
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
  if (options?.reduced) reduceStaticPreviewGeometry(model);
  if (asObj(model.asset).version !== "2.0") {
    throw new Error("unsupported glTF version");
  }
  const buffers = asArr(model.buffers);
  const bufferViews = asArr(model.bufferViews);
  const accessors = asArr(model.accessors);
  const meshes = asArr(model.meshes);
  const skins = asArr(model.skins);

  if (
    buffers.length === 0 ||
    asObj(buffers[0]).uri !== undefined ||
    bufferViews.length > 4096 ||
    accessors.length > 4096
  ) {
    throw new Error("GLB layout unsupported");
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
    if (accIdx >= accessors.length) {
      throw new Error("GLB accessor index out of bounds");
    }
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

  // Validate every geometry bufferView span before fetching or allocating.
  interface ViewSpan {
    viewIndex: number;
    meshopt: boolean;
    start: number;
    length: number;
    decodedLength: number;
  }
  const spans: ViewSpan[] = [];
  let maxMeshoptDecodedBytes = 0;
  let totalMeshoptBudget = 0;
  for (const viewIndex of neededViews) {
    if (viewIndex >= bufferViews.length) {
      throw new Error("GLB bufferView index out of bounds");
    }
    const bv = asObj(bufferViews[viewIndex]);
    const meshoptExt = asObj(asObj(bv.extensions).EXT_meshopt_compression);
    if (Object.keys(meshoptExt).length > 0) {
      const bufIdx = meshoptExt.buffer;
      const start =
        meshoptExt.byteOffset === undefined ? 0 : meshoptExt.byteOffset;
      const length = meshoptExt.byteLength;
      const decodedLen = bv.byteLength;
      const count = meshoptExt.count;
      const stride = meshoptExt.byteStride;
      if (
        bufIdx !== 0 ||
        !isNonNegInt(start) ||
        !isNonNegInt(length) ||
        length === 0 ||
        start + length > binDataLength ||
        !isNonNegInt(decodedLen) ||
        !isNonNegInt(count) ||
        !isNonNegInt(stride) ||
        count === 0 ||
        stride === 0 ||
        stride > 256 ||
        count > 1_000_000 ||
        count * stride !== decodedLen
      ) {
        throw new Error("GLB meshopt range invalid");
      }
      totalMeshoptBudget += decodedLen + length;
      if (totalMeshoptBudget > 8 * 1024 * 1024) {
        throw new RangeError("GLB meshopt budget");
      }
      if (decodedLen > maxMeshoptDecodedBytes) {
        maxMeshoptDecodedBytes = decodedLen;
      }
      spans.push({
        viewIndex,
        meshopt: true,
        start,
        length,
        decodedLength: decodedLen,
      });
    } else {
      const bufIdx = bv.buffer;
      const start = bv.byteOffset === undefined ? 0 : bv.byteOffset;
      const length = bv.byteLength;
      if (
        bufIdx !== 0 ||
        !isNonNegInt(start) ||
        !isNonNegInt(length) ||
        length === 0 ||
        start + length > binDataLength
      ) {
        throw new Error("GLB bufferView range invalid");
      }
      spans.push({
        viewIndex,
        meshopt: false,
        start,
        length,
        decodedLength: 0,
      });
    }
  }
  spans.sort((a, b) => a.start - b.start || a.length - b.length);

  // Coalesce sorted spans into disjoint, 4-byte-aligned ranges so overlapping
  // and duplicated BufferViews share the exact same bytes in the compact BIN
  // chunk with zero amplification and preserved 4-byte alignment.
  interface MergedRange {
    start: number;
    end: number;
    compactOffset: number;
  }
  const merged: MergedRange[] = [];
  for (const span of spans) {
    const alignedStart = span.start - (span.start % 4);
    const spanEnd = span.start + span.length;
    const prev = merged[merged.length - 1];
    if (
      prev &&
      alignedStart <= prev.end + COALESCE_GAP_BYTES &&
      Math.max(prev.end, spanEnd) - prev.start <= BINARY_CHUNK_BYTES
    ) {
      prev.end = Math.max(prev.end, spanEnd);
    } else if (prev && alignedStart < prev.end) {
      // Strictly overlapping span exceeding 1 MiB coalescing window: extend
      // the same disjoint range (it will be split into <= 1 MiB requests below).
      prev.end = Math.max(prev.end, spanEnd);
    } else {
      merged.push({ start: alignedStart, end: spanEnd, compactOffset: 0 });
    }
  }

  // Assign 4-byte-aligned compact offsets for each disjoint merged range and
  // build bounded <= 1 MiB HTTP Range requests.
  interface RangeRequest {
    sourceStart: number;
    length: number;
    destOffset: number;
  }
  const requests: RangeRequest[] = [];
  let compactOffset = 0;
  let totalNetworkBinBytes = 0;
  for (const range of merged) {
    range.compactOffset = compactOffset;
    const rangeLen = range.end - range.start;
    totalNetworkBinBytes += rangeLen;
    if (totalNetworkBinBytes > maxGeometryBytes) {
      throw new RangeError("GLB geometry thumbnail budget");
    }
    for (let pos = range.start; pos < range.end; pos += BINARY_CHUNK_BYTES) {
      const chunkLen = Math.min(BINARY_CHUNK_BYTES, range.end - pos);
      requests.push({
        sourceStart: pos,
        length: chunkLen,
        destOffset: compactOffset + (pos - range.start),
      });
    }
    compactOffset = Math.ceil((compactOffset + rangeLen) / 4) * 4;
  }
  const maxRequests = options?.local ? 128 : MAX_GEOMETRY_RANGE_REQUESTS;
  if (requests.length > maxRequests) {
    throw new RangeError("GLB geometry request budget");
  }

  // Ensure buffer 0 is large enough for any Meshopt decoded bufferView length
  // validated by validateModelStructure (byteOffset=0, byteLength=count*stride).
  const compactBinLength = Math.max(
    compactOffset,
    Math.ceil(maxMeshoptDecodedBytes / 4) * 4,
  );

  // Remap every BufferView onto its enclosing disjoint merged range BEFORE
  // fetching or allocating the final GLB buffer.
  const remappedViews = bufferViews.map((raw) => ({ ...asObj(raw) }));
  for (let i = 0; i < remappedViews.length; i++) {
    if (!neededViews.has(i)) {
      remappedViews[i] = { buffer: 0, byteOffset: 0, byteLength: 0 };
    }
  }

  let mergedIdx = 0;
  for (const span of spans) {
    while (
      mergedIdx < merged.length &&
      (merged[mergedIdx]?.end ?? 0) < span.start + span.length
    ) {
      mergedIdx++;
    }
    const container = merged[mergedIdx];
    if (
      !container ||
      span.start < container.start ||
      span.start + span.length > container.end
    ) {
      throw new Error("GLB geometry range mapping failed");
    }
    const destOffset = container.compactOffset + (span.start - container.start);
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
        targetView.buffer = 0;
        targetView.byteOffset = 0;
        targetView.byteLength = span.decodedLength;
        targetView.extensions = exts;
      } else {
        targetView.buffer = 0;
        targetView.byteOffset = destOffset;
        targetView.byteLength = span.length;
      }
    }
  }

  // Strip textures, images, and animations from the compact geometry-only JSON.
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
    buffers: [{ byteLength: compactBinLength }],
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
  if (paddedJsonLen > MAX_GLB_JSON_BYTES) {
    throw new RangeError("GLB compact JSON budget");
  }
  const totalLen = 12 + 8 + paddedJsonLen + 8 + compactBinLength;
  // Enforce cumulative assembly-memory budget (final GLB + alignment padding +
  // JSON + meshopt headroom) BEFORE allocating the single output buffer.
  if (totalLen > maxGeometryBytes) {
    throw new RangeError("GLB compact assembly budget");
  }

  // Allocate a single output GLB buffer and stream each Range chunk directly
  // into its destination offset (no intermediate per-BufferView or compactBin
  // allocations).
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
  glbView.setUint32(binHeaderPos, compactBinLength, true);
  glbView.setUint32(binHeaderPos + 4, 0x004e4942, true); // BIN\0
  const binDataStart = binHeaderPos + 8;

  // Fetch geometry ranges with ETag pinning directly into the final GLB buffer.
  let fetchedBytes = 12 + sample.headers.length * 8 + sample.json.length;
  for (const req of requests) {
    signal.throwIfAborted();
    const part = await fetchRange(
      binDataOffset + req.sourceStart,
      req.length,
      tag,
    );
    signal.throwIfAborted();
    if (
      !part ||
      part.tag !== tag ||
      part.total !== sample.size ||
      part.body.length > Math.ceil(req.length / 3) * 4
    ) {
      throw new Error("GLB range unavailable");
    }
    const bytes = base64Bytes(part.body);
    if (bytes.length !== req.length) throw new Error("GLB short range");
    glb.set(bytes, binDataStart + req.destOffset);
    fetchedBytes += req.length;
  }

  return {
    blob: new Blob([glb], { type: "model/gltf-binary" }),
    sample,
    sourceBytes: sample.size,
    fetchedBytes,
  };
}
