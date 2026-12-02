import type { AssetFormat, ImageFormat, ModelFormat } from "../../types/asset";
import type {
  BufferReference,
  DependencyStatus,
  ExtractedEmbeddedTexture,
  ModelDependency,
  ModelDetails,
  ModelValidationCoverage,
  TextureReference,
} from "../../types/model";
import { parseRasterDimensions } from "./dimensions";
import { MAX_ASSET_BYTES, MAX_MODEL_BYTES } from "./resource";
import { matchesRasterSignature } from "./signatures";
import { inspectTexture, sniffTextureFormat } from "./texture";
import { validateSafeZipRelativePath } from "./zip";

const COMPONENT_BYTE_SIZES: Record<number, number> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
};

const TYPE_COMPONENT_COUNTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

const INDEX_COMPONENT_TYPES = new Set([5121, 5123, 5125]);

const SUPPORTED_CORE_EXTENSIONS = new Set([
  "KHR_materials_unlit",
  "KHR_texture_transform",
  "KHR_materials_pbrSpecularGlossiness",
  "KHR_materials_emissive_strength",
  "KHR_materials_ior",
  "KHR_texture_basisu",
  "EXT_texture_webp",
]);

const RASTER_TEXTURE_FORMATS: Array<Exclude<ImageFormat, "svg">> = [
  "png",
  "jpeg",
  "webp",
  "avif",
  "gif",
];

const MIME_BY_IMAGE_FORMAT: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  ktx2: "image/ktx2",
  hdr: "image/vnd.radiance",
};

const EXT_BY_IMAGE_FORMAT: Record<string, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  avif: "avif",
  gif: "gif",
  ktx2: "ktx2",
  hdr: "hdr",
};

export interface ExtractedModelTextureFile {
  index: number;
  name: string;
  format: AssetFormat;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
  width?: number;
  height?: number;
}

export interface DependencyResolutionRequest {
  role: "buffer" | "image";
  index: number;
  uri: string;
  expectedByteLength?: number;
}

export interface DependencyResolutionResult {
  status: DependencyStatus;
  matchedAsset: string | null;
  byteLength?: number | null;
}

export type DependencyResolver = (
  req: DependencyResolutionRequest,
) => DependencyResolutionResult;

interface ParsedModelContainer {
  jsonBytes: Uint8Array;
  binChunk: Uint8Array | null;
}

export function isModelFormat(format: AssetFormat): format is ModelFormat {
  return format === "glb" || format === "gltf";
}

export function modelFormat(mime: string): ModelFormat | null {
  const clean = mime.split(";", 1)[0]?.trim().toLowerCase();
  if (clean === "model/gltf-binary") return "glb";
  if (clean === "model/gltf+json") return "gltf";
  return null;
}

export function sniffModelFormat(bytes: Uint8Array): ModelFormat | null {
  if (bytes.length >= 20) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (
      view.getUint32(0, true) === 0x46546c67 &&
      view.getUint32(4, true) === 2
    ) {
      return "glb";
    }
  }
  if (bytes.length > 0 && bytes.length <= MAX_MODEL_BYTES) {
    try {
      const sample = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, Math.min(bytes.length, 4096)),
      );
      if (sample.trimStart().startsWith("{") && sample.includes('"asset"')) {
        return "gltf";
      }
    } catch {}
  }
  return null;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid model object");
  }
  return value as Record<string, unknown>;
}

function collection(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10000) {
    throw new Error("invalid model collection");
  }
  return value;
}

function nonNegSafeInt(value: unknown, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("invalid integer value");
  }
  return value;
}

function parseContainer(
  bytes: Uint8Array,
  format: ModelFormat,
): ParsedModelContainer {
  if (bytes.length === 0 || bytes.length > MAX_MODEL_BYTES) {
    throw new Error("invalid model size");
  }
  if (format === "gltf") {
    return { jsonBytes: bytes, binChunk: null };
  }
  if (bytes.length < 20) throw new Error("truncated GLB");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.length
  ) {
    throw new Error("invalid GLB header");
  }
  let offset = 12;
  let jsonBytes: Uint8Array | null = null;
  let binChunk: Uint8Array | null = null;
  let chunks = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length || ++chunks > 32) {
      throw new Error("invalid GLB chunk");
    }
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    if (length % 4 !== 0 || end > bytes.length) {
      throw new Error("invalid GLB chunk length");
    }
    if (chunks === 1) {
      if (type !== 0x4e4f534a) throw new Error("missing JSON chunk");
      jsonBytes = bytes.subarray(start, end);
    } else if (type === 0x4e4f534a) {
      throw new Error("duplicate JSON chunk");
    } else if (type === 0x004e4942) {
      if (binChunk !== null) throw new Error("duplicate BIN chunk");
      binChunk = bytes.subarray(start, end);
    }
    offset = end;
  }
  if (!jsonBytes) throw new Error("missing model JSON");
  return { jsonBytes, binChunk };
}

function safeReferenceName(value: string): string {
  const leaf = value.split(/[?#]/, 1)[0]?.split("/").pop() ?? "";
  return leaf.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

function sanitizeDisplayUri(value: string): string {
  // Strip query, hash, and userinfo to prevent leaking signed URL tokens or credentials.
  const withoutFrag = value.split("#", 1)[0] ?? value;
  const withoutQuery = withoutFrag.split("?", 1)[0] ?? withoutFrag;
  return withoutQuery
    .replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/, "")
    .replace(/^\/+/, "")
    .slice(0, 240);
}

function parseDataUriBytes(
  uri: string,
  maxBytes: number,
): { mime: string; bytes: Uint8Array<ArrayBuffer> } | null {
  const comma = uri.indexOf(",");
  if (comma < 5) return null;
  const meta = uri.slice(5, comma);
  const parts = meta.split(";");
  const mime = (parts[0] || "application/octet-stream").trim().toLowerCase();
  const isBase64 = parts
    .slice(1)
    .some((p) => p.trim().toLowerCase() === "base64");
  const payload = uri.slice(comma + 1);
  if (isBase64) {
    const clean = payload.replace(/\s+/g, "");
    if (clean.length > Math.ceil(maxBytes / 3) * 4) {
      throw new Error("oversize embedded data");
    }
    const binary = atob(clean);
    if (binary.length === 0 || binary.length > maxBytes) {
      throw new Error("oversize embedded data");
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mime, bytes };
  }
  if (payload.length > maxBytes * 3) {
    throw new Error("oversize embedded data");
  }
  const text = decodeURIComponent(payload);
  const encoded = new TextEncoder().encode(text);
  if (encoded.length === 0 || encoded.length > maxBytes) {
    throw new Error("oversize embedded data");
  }
  const copy = new Uint8Array(encoded.length);
  copy.set(encoded);
  return { mime, bytes: copy };
}

function detectImagePayload(bytes: Uint8Array): {
  format: AssetFormat;
  mimeType: string;
  width?: number;
  height?: number;
} | null {
  for (const fmt of RASTER_TEXTURE_FORMATS) {
    if (matchesRasterSignature(bytes, fmt)) {
      const dims = parseRasterDimensions(bytes, fmt);
      return {
        format: fmt,
        mimeType: MIME_BY_IMAGE_FORMAT[fmt] ?? "image/png",
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      };
    }
  }
  const texFmt = sniffTextureFormat(bytes);
  if (texFmt) {
    const meta = inspectTexture(bytes, texFmt);
    return {
      format: texFmt,
      mimeType: MIME_BY_IMAGE_FORMAT[texFmt] ?? "application/octet-stream",
      width: meta.width,
      height: meta.height,
    };
  }
  return null;
}

function safeIdentifierList(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error("invalid extension list");
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > 80) {
      throw new Error("invalid extension name");
    }
    const safe = item.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!result.includes(safe)) result.push(safe);
  }
  return result;
}

function validateModelStructure(
  bytes: Uint8Array,
  format: ModelFormat,
): {
  model: Record<string, unknown>;
  assetInfo: Record<string, unknown>;
  binChunk: Uint8Array | null;
  images: unknown[];
  textures: unknown[];
  rawBuffers: unknown[];
  views: Array<{
    buffer: number;
    byteOffset: number;
    byteLength: number;
    byteStride: number | undefined;
  }>;
  accessors: unknown[];
  accessorTypes: Set<string>;
  bufferBytesByIndex: Array<Uint8Array | null>;
  imageExtensions: Map<number, string[]>;
  extensionsUsed: string[];
  extensionsRequired: string[];
} {
  const { jsonBytes, binChunk } = parseContainer(bytes, format);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
  const model = object(JSON.parse(text));
  const assetInfo = object(model.asset);
  if (assetInfo.version !== "2.0") {
    throw new Error("unsupported glTF version");
  }

  const rawBuffers = collection(model.buffers);
  const viewsRaw = collection(model.bufferViews);
  const accessors = collection(model.accessors);
  const meshes = collection(model.meshes);
  const materials = collection(model.materials);
  const images = collection(model.images);
  const textures = collection(model.textures);

  const bufferLengths: number[] = [];
  const bufferBytesByIndex: Array<Uint8Array | null> = [];
  for (let i = 0; i < rawBuffers.length; i++) {
    const buffer = object(rawBuffers[i]);
    const byteLength = nonNegSafeInt(buffer.byteLength);
    bufferLengths.push(byteLength);
    if (typeof buffer.uri === "string" && buffer.uri.startsWith("data:")) {
      const parsed = parseDataUriBytes(buffer.uri, MAX_MODEL_BYTES);
      if (!parsed || parsed.bytes.length < byteLength) {
        throw new Error("truncated data URI buffer");
      }
      bufferBytesByIndex.push(parsed.bytes);
    } else if (format === "glb" && i === 0 && buffer.uri === undefined) {
      if (!binChunk || binChunk.length < byteLength) {
        throw new Error("truncated GLB binary chunk");
      }
      bufferBytesByIndex.push(binChunk);
    } else {
      bufferBytesByIndex.push(null);
    }
  }

  const views: Array<{
    buffer: number;
    byteOffset: number;
    byteLength: number;
    byteStride: number | undefined;
  }> = [];
  for (const rawView of viewsRaw) {
    const bv = object(rawView);
    const bufferIndex = bv.buffer;
    if (
      typeof bufferIndex !== "number" ||
      !Number.isInteger(bufferIndex) ||
      bufferIndex < 0 ||
      bufferIndex >= rawBuffers.length
    ) {
      throw new Error("invalid bufferView buffer reference");
    }
    const byteOffset = nonNegSafeInt(bv.byteOffset, 0);
    const byteLength = nonNegSafeInt(bv.byteLength);
    const targetBufLen = bufferLengths[bufferIndex] ?? 0;
    if (byteOffset + byteLength > targetBufLen) {
      throw new Error("bufferView exceeds buffer length");
    }
    let byteStride: number | undefined;
    if (bv.byteStride !== undefined) {
      byteStride = nonNegSafeInt(bv.byteStride);
      if (byteStride < 4 || byteStride > 252 || byteStride % 4 !== 0) {
        throw new Error("invalid bufferView byteStride");
      }
    }
    views.push({ buffer: bufferIndex, byteOffset, byteLength, byteStride });
  }

  const accessorTypes = new Set<string>();
  for (const rawAcc of accessors) {
    const acc = object(rawAcc);
    let viewInfo: (typeof views)[number] | undefined;
    if (acc.bufferView !== undefined) {
      if (
        typeof acc.bufferView !== "number" ||
        !Number.isInteger(acc.bufferView) ||
        acc.bufferView < 0 ||
        acc.bufferView >= views.length
      ) {
        throw new Error("invalid accessor bufferView reference");
      }
      viewInfo = views[acc.bufferView];
    }
    const accOffset = nonNegSafeInt(acc.byteOffset, 0);
    let elemComponents: number | undefined;
    if (acc.type !== undefined) {
      if (
        typeof acc.type !== "string" ||
        !Object.hasOwn(TYPE_COMPONENT_COUNTS, acc.type)
      ) {
        throw new Error("invalid accessor type");
      }
      accessorTypes.add(acc.type);
      elemComponents = TYPE_COMPONENT_COUNTS[acc.type];
    }
    let compSize: number | undefined;
    if (acc.componentType !== undefined) {
      if (
        typeof acc.componentType !== "number" ||
        !Object.hasOwn(COMPONENT_BYTE_SIZES, acc.componentType)
      ) {
        throw new Error("invalid accessor componentType");
      }
      compSize = COMPONENT_BYTE_SIZES[acc.componentType];
    }
    const count =
      acc.count !== undefined ? nonNegSafeInt(acc.count) : undefined;
    if (viewInfo) {
      if (accOffset > viewInfo.byteLength) {
        throw new Error("accessor offset exceeds bufferView");
      }
      if (compSize !== undefined && accOffset % compSize !== 0) {
        throw new Error("unaligned accessor byteOffset");
      }
      if (
        compSize !== undefined &&
        elemComponents !== undefined &&
        count !== undefined &&
        count > 0
      ) {
        const elementBytes = compSize * elemComponents;
        const stride = viewInfo.byteStride ?? elementBytes;
        if (stride < elementBytes) {
          throw new Error("bufferView stride smaller than element");
        }
        const requiredBytes = accOffset + (count - 1) * stride + elementBytes;
        if (requiredBytes > viewInfo.byteLength) {
          throw new Error("accessor exceeds bufferView length");
        }
      }
    }
    if (acc.sparse !== undefined) {
      const sparse = object(acc.sparse);
      const sparseCount = nonNegSafeInt(sparse.count);
      if (sparseCount === 0 || (count !== undefined && sparseCount > count)) {
        throw new Error("invalid sparse accessor count");
      }
      const indicesObj = object(sparse.indices);
      const indBvIdx = nonNegSafeInt(indicesObj.bufferView);
      const indBv = views[indBvIdx];
      const indCt = indicesObj.componentType;
      if (
        !indBv ||
        typeof indCt !== "number" ||
        !INDEX_COMPONENT_TYPES.has(indCt)
      ) {
        throw new Error("invalid sparse indices declaration");
      }
      const indSize = COMPONENT_BYTE_SIZES[indCt] ?? 1;
      const indOff = nonNegSafeInt(indicesObj.byteOffset, 0);
      if (
        indOff % indSize !== 0 ||
        indOff + sparseCount * indSize > indBv.byteLength
      ) {
        throw new Error("sparse indices exceed bufferView length");
      }
      const valuesObj = object(sparse.values);
      const valBvIdx = nonNegSafeInt(valuesObj.bufferView);
      const valBv = views[valBvIdx];
      if (!valBv) throw new Error("invalid sparse values bufferView");
      const valOff = nonNegSafeInt(valuesObj.byteOffset, 0);
      if (compSize !== undefined && elemComponents !== undefined) {
        if (
          valOff % compSize !== 0 ||
          valOff + sparseCount * compSize * elemComponents > valBv.byteLength
        ) {
          throw new Error("sparse values exceed bufferView length");
        }
      }
    }
  }

  for (const rawMesh of meshes) {
    const mesh = object(rawMesh);
    for (const rawPrim of collection(mesh.primitives)) {
      const prim = object(rawPrim);
      if (prim.attributes !== undefined) {
        const attrs = object(prim.attributes);
        for (const accIdx of Object.values(attrs)) {
          if (
            typeof accIdx !== "number" ||
            !Number.isInteger(accIdx) ||
            accIdx < 0 ||
            accIdx >= accessors.length
          ) {
            throw new Error("invalid primitive attribute accessor");
          }
        }
      }
      if (prim.indices !== undefined) {
        if (
          typeof prim.indices !== "number" ||
          !Number.isInteger(prim.indices) ||
          prim.indices < 0 ||
          prim.indices >= accessors.length
        ) {
          throw new Error("invalid primitive indices accessor");
        }
        const idxAcc = object(accessors[prim.indices]);
        if (idxAcc.type !== undefined && idxAcc.type !== "SCALAR") {
          throw new Error("primitive indices accessor must be SCALAR");
        }
        if (
          idxAcc.componentType !== undefined &&
          (typeof idxAcc.componentType !== "number" ||
            !INDEX_COMPONENT_TYPES.has(idxAcc.componentType))
        ) {
          throw new Error("invalid primitive indices componentType");
        }
      }
      if (
        prim.material !== undefined &&
        (typeof prim.material !== "number" ||
          !Number.isInteger(prim.material) ||
          prim.material < 0 ||
          prim.material >= materials.length)
      ) {
        throw new Error("invalid primitive material reference");
      }
    }
  }

  const imageExtensions = new Map<number, string[]>();
  const addImageExt = (imgIdx: number, extName: string) => {
    const existing = imageExtensions.get(imgIdx) ?? [];
    if (!existing.includes(extName)) existing.push(extName);
    imageExtensions.set(imgIdx, existing);
  };

  for (const texture of textures) {
    const item = object(texture);
    if (item.source !== undefined) {
      if (
        typeof item.source !== "number" ||
        !Number.isInteger(item.source) ||
        item.source < 0 ||
        item.source >= images.length
      ) {
        throw new Error("invalid texture reference");
      }
    }
    if (item.extensions !== undefined) {
      const texExts = object(item.extensions);
      for (const [extName, extBody] of Object.entries(texExts)) {
        if (
          typeof extBody === "object" &&
          extBody !== null &&
          !Array.isArray(extBody)
        ) {
          const src = (extBody as Record<string, unknown>).source;
          if (src !== undefined) {
            if (
              typeof src !== "number" ||
              !Number.isInteger(src) ||
              src < 0 ||
              src >= images.length
            ) {
              throw new Error("invalid extension texture reference");
            }
            addImageExt(
              src,
              extName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80),
            );
          }
        }
      }
    }
  }

  const extensionsUsed = safeIdentifierList(model.extensionsUsed);
  const extensionsRequired = safeIdentifierList(model.extensionsRequired);

  return {
    model,
    assetInfo,
    binChunk,
    images,
    textures,
    rawBuffers,
    views,
    accessors,
    accessorTypes,
    bufferBytesByIndex,
    imageExtensions,
    extensionsUsed,
    extensionsRequired,
  };
}

export function extractEmbeddedModelTextures(
  bytes: Uint8Array,
  format: ModelFormat,
): ExtractedModelTextureFile[] {
  const parsed = validateModelStructure(bytes, format);
  const results: ExtractedModelTextureFile[] = [];
  for (let i = 0; i < Math.min(parsed.images.length, 64); i++) {
    const image = object(parsed.images[i]);
    let slice: Uint8Array<ArrayBuffer> | null = null;
    if (image.bufferView !== undefined) {
      if (
        typeof image.bufferView !== "number" ||
        !Number.isInteger(image.bufferView) ||
        image.bufferView < 0 ||
        image.bufferView >= parsed.views.length
      ) {
        throw new Error("invalid image buffer reference");
      }
      const bv = parsed.views[image.bufferView];
      const backing = bv ? parsed.bufferBytesByIndex[bv.buffer] : null;
      if (bv && backing) {
        if (bv.byteOffset + bv.byteLength > backing.length) {
          throw new Error("image bufferView out of range");
        }
        if (bv.byteLength > 0 && bv.byteLength <= MAX_ASSET_BYTES) {
          const copy = new Uint8Array(bv.byteLength);
          copy.set(
            backing.subarray(bv.byteOffset, bv.byteOffset + bv.byteLength),
          );
          slice = copy;
        }
      }
    } else if (typeof image.uri === "string" && image.uri.startsWith("data:")) {
      const parsedUri = parseDataUriBytes(image.uri, MAX_ASSET_BYTES);
      if (parsedUri) {
        slice = parsedUri.bytes;
      }
    }
    if (!slice) continue;
    const detected = detectImagePayload(slice);
    if (!detected) continue;
    const rawName =
      typeof image.name === "string" && image.name.trim()
        ? safeReferenceName(image.name.trim())
        : `embedded-texture-${i + 1}`;
    const ext = EXT_BY_IMAGE_FORMAT[detected.format] ?? "bin";
    const finalName = rawName.toLowerCase().endsWith(`.${ext}`)
      ? rawName
      : `${rawName}.${ext}`;
    results.push({
      index: i,
      name: finalName,
      format: detected.format,
      mimeType: detected.mimeType,
      bytes: slice,
      ...(detected.width !== undefined ? { width: detected.width } : {}),
      ...(detected.height !== undefined ? { height: detected.height } : {}),
    });
  }
  return results;
}

function classifySafeRelativeDependencyUri(rawUri: string): string | null {
  if (!rawUri || rawUri.length > 8192) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUri)) return null;
  const clean = rawUri.split("#", 1)[0]?.split("?", 1)[0] ?? "";
  return validateSafeZipRelativePath(clean);
}

export function inspectModel(
  bytes: Uint8Array,
  format: ModelFormat,
  matchOrOptions?:
    | ((uri: string) => string | null)
    | { resolveDependency?: DependencyResolver },
): ModelDetails {
  const resolveDep: DependencyResolver =
    typeof matchOrOptions === "function"
      ? (req) => {
          if (req.role === "buffer") {
            return { status: "missing", matchedAsset: null };
          }
          const matched = matchOrOptions(req.uri);
          return {
            status: matched ? "present" : "missing",
            matchedAsset: matched,
          };
        }
      : (matchOrOptions?.resolveDependency ??
        (() => ({ status: "missing", matchedAsset: null })));

  const parsed = validateModelStructure(bytes, format);
  const generator =
    typeof parsed.assetInfo.generator === "string" &&
    parsed.assetInfo.generator.trim()
      ? parsed.assetInfo.generator
          .trim()
          .replace(/[^\x20-\x7E]/g, " ")
          .slice(0, 120)
      : null;

  const dependencies: ModelDependency[] = [];

  const buffers: BufferReference[] = parsed.rawBuffers
    .slice(0, 100)
    .map((raw, index) => {
      const buffer = object(raw);
      const byteLength = nonNegSafeInt(buffer.byteLength);
      if (typeof buffer.uri === "string" && !buffer.uri.startsWith("data:")) {
        const uri = buffer.uri;
        const safeRel = classifySafeRelativeDependencyUri(uri);
        const isUnsafeTraversal = !safeRel && !/^https?:\/\//i.test(uri);
        const resolved = isUnsafeTraversal
          ? { status: "invalid_uri" as const, matchedAsset: null }
          : resolveDep({
              role: "buffer",
              index,
              uri,
              expectedByteLength: byteLength,
            });
        dependencies.push({
          id: `buffer:${index}`,
          role: "buffer",
          index,
          sourceKind: "external",
          uri: sanitizeDisplayUri(uri),
          safeRelativePath: safeRel,
          mimeType: "application/octet-stream",
          byteLength,
          matchedAsset: resolved.matchedAsset,
          status: resolved.status,
        });
        return {
          index,
          byteLength,
          kind: "external",
          name: safeReferenceName(uri),
        };
      }
      const isDataUri =
        typeof buffer.uri === "string" && buffer.uri.startsWith("data:");
      dependencies.push({
        id: `buffer:${index}`,
        role: "buffer",
        index,
        sourceKind: isDataUri ? "data_uri" : "glb_bin",
        uri: null,
        safeRelativePath: null,
        mimeType: "application/octet-stream",
        byteLength,
        matchedAsset: null,
        status: parsed.bufferBytesByIndex[index] ? "validated" : "missing",
      });
      return {
        index,
        byteLength,
        kind: "embedded",
        name: "",
      };
    });

  const extractedByImageIndex = new Map<number, ExtractedModelTextureFile>();
  for (const extracted of extractEmbeddedModelTextures(bytes, format)) {
    extractedByImageIndex.set(extracted.index, extracted);
  }

  const references: TextureReference[] = parsed.images
    .slice(0, 100)
    .map((raw, index) => {
      const image = object(raw);
      const extList = parsed.imageExtensions.get(index);
      const extracted = extractedByImageIndex.get(index);
      if (image.bufferView !== undefined) {
        if (
          typeof image.bufferView !== "number" ||
          !Number.isInteger(image.bufferView) ||
          image.bufferView < 0 ||
          image.bufferView >= parsed.views.length
        ) {
          throw new Error("invalid image buffer reference");
        }
        const bv = parsed.views[image.bufferView];
        dependencies.push({
          id: `image:${index}`,
          role: "image",
          index,
          sourceKind: "buffer_view",
          uri: null,
          safeRelativePath: null,
          mimeType:
            extracted?.mimeType ??
            (typeof image.mimeType === "string" ? image.mimeType : null),
          byteLength: extracted?.bytes.length ?? bv?.byteLength ?? null,
          matchedAsset: null,
          status: extracted ? "validated" : "unsupported",
          ...(extList ? { extensions: extList } : {}),
        });
        return {
          index,
          kind: "embedded",
          name: extracted?.name ?? "",
          matchedAsset: null,
        };
      }
      if (typeof image.uri === "string") {
        if (image.uri.startsWith("data:")) {
          dependencies.push({
            id: `image:${index}`,
            role: "image",
            index,
            sourceKind: "data_uri",
            uri: null,
            safeRelativePath: null,
            mimeType: extracted?.mimeType ?? null,
            byteLength: extracted?.bytes.length ?? null,
            matchedAsset: null,
            status: extracted ? "validated" : "unsupported",
            ...(extList ? { extensions: extList } : {}),
          });
          return {
            index,
            kind: "embedded",
            name: extracted?.name ?? "",
            matchedAsset: null,
          };
        }
        if (image.uri.length <= 8192) {
          const safeRel = classifySafeRelativeDependencyUri(image.uri);
          const isUnsafeTraversal =
            !safeRel && !/^https?:\/\//i.test(image.uri);
          const resolved = isUnsafeTraversal
            ? { status: "invalid_uri" as const, matchedAsset: null }
            : resolveDep({ role: "image", index, uri: image.uri });
          dependencies.push({
            id: `image:${index}`,
            role: "image",
            index,
            sourceKind: "external",
            uri: sanitizeDisplayUri(image.uri),
            safeRelativePath: safeRel,
            mimeType:
              typeof image.mimeType === "string" ? image.mimeType : null,
            byteLength: resolved.byteLength ?? null,
            matchedAsset: resolved.matchedAsset,
            status: resolved.status,
            ...(extList ? { extensions: extList } : {}),
          });
          return {
            index,
            kind: "external",
            name: safeReferenceName(image.uri),
            matchedAsset: resolved.matchedAsset,
          };
        }
      }
      dependencies.push({
        id: `image:${index}`,
        role: "image",
        index,
        sourceKind: "external",
        uri: null,
        safeRelativePath: null,
        mimeType: null,
        byteLength: null,
        matchedAsset: null,
        status: "unsupported",
        ...(extList ? { extensions: extList } : {}),
      });
      return { index, kind: "unknown", name: "", matchedAsset: null };
    });

  const embeddedTextures: ExtractedEmbeddedTexture[] = [
    ...extractedByImageIndex.values(),
  ].map((item) => ({
    index: item.index,
    name: item.name,
    mimeType: item.mimeType,
    byteLength: item.bytes.length,
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
  }));

  const notes: string[] = [];
  if (parsed.extensionsUsed.includes("KHR_draco_mesh_compression")) {
    notes.push("Draco mesh compression declared (metadata only)");
  }
  if (parsed.extensionsUsed.includes("EXT_meshopt_compression")) {
    notes.push("Meshopt compression declared (metadata only)");
  }
  if (parsed.extensionsUsed.includes("KHR_texture_basisu")) {
    notes.push("KTX2/BasisU texture extension declared");
  }
  if (buffers.some((b) => b.kind === "external")) {
    notes.push(
      "External URIs resolve only against recorded tab responses; nothing is fetched.",
    );
  }

  const hasUnsupportedReqExt = parsed.extensionsRequired.some(
    (ext) => !SUPPORTED_CORE_EXTENSIONS.has(ext),
  );
  const hasIncompleteDeps = dependencies.some(
    (dep) =>
      dep.status === "missing" ||
      dep.status === "ambiguous" ||
      dep.status === "invalid_uri",
  );
  const validationCoverage: ModelValidationCoverage = hasUnsupportedReqExt
    ? "unsupported_extension"
    : hasIncompleteDeps
      ? "incomplete_dependencies"
      : "structural";

  const seenPaths = new Set<string>();
  let pathCollision = false;
  for (const dep of dependencies) {
    if (dep.sourceKind === "external") {
      if (!dep.safeRelativePath) {
        pathCollision = true;
        break;
      }
      const lower = dep.safeRelativePath.toLowerCase();
      if (seenPaths.has(lower)) {
        pathCollision = true;
        break;
      }
      seenPaths.add(lower);
    }
  }

  const packageReady =
    validationCoverage === "structural" &&
    !pathCollision &&
    dependencies.every(
      (dep) => dep.status === "validated" || dep.status === "present",
    );

  const checksPerformed = [
    format === "glb"
      ? "GLB header & chunk order (JSON/BIN)"
      : "glTF 2.0 JSON container",
    "bufferView / accessor byte ranges & sparse bounds",
    "mesh primitive & extension image references",
    ...(embeddedTextures.length > 0
      ? ["embedded texture signatures & dimensions"]
      : []),
  ];

  return {
    version: "2.0",
    generator,
    scenes: collection(parsed.model.scenes).length,
    nodes: collection(parsed.model.nodes).length,
    meshes: collection(parsed.model.meshes).length,
    materials: collection(parsed.model.materials).length,
    textures: parsed.textures.length,
    images: parsed.images.length,
    animations: collection(parsed.model.animations).length,
    bufferViews: parsed.views.length,
    accessors: parsed.accessors.length,
    accessorTypes: [...parsed.accessorTypes],
    buffers,
    extensionsUsed: parsed.extensionsUsed,
    extensionsRequired: parsed.extensionsRequired,
    notes,
    references,
    validationCoverage,
    checksPerformed,
    dependencies,
    embeddedTextures,
    packageReady,
  };
}

export function createModelBlob(
  content: string,
  encoding: string,
  format: ModelFormat,
): Blob {
  let bytes: Uint8Array<ArrayBuffer>;
  if (encoding === "base64") {
    const clean = content.replace(/\s+/g, "");
    if (clean.length > Math.ceil(MAX_MODEL_BYTES / 3) * 4) {
      throw new Error("oversize");
    }
    const binary = atob(clean);
    if (binary.length === 0 || binary.length > MAX_MODEL_BYTES) {
      throw new Error("oversize");
    }
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
  } else if (encoding === "" && format === "gltf") {
    if (content.length > MAX_MODEL_BYTES) throw new Error("oversize");
    const encoded = new TextEncoder().encode(content);
    bytes = new Uint8Array(encoded.length);
    bytes.set(encoded);
  } else {
    throw new Error("unsupported encoding");
  }
  inspectModel(bytes, format);
  return new Blob([bytes], {
    type: format === "glb" ? "model/gltf-binary" : "model/gltf+json",
  });
}
