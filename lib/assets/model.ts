import type { AssetFormat, ImageFormat, ModelFormat } from "../../types/asset";
import type { DracoPrimitive } from "../../types/local-decoder";
import type {
  BufferReference,
  DependencyStatus,
  ExtractedEmbeddedTexture,
  GeometrySummary,
  ModelDependency,
  ModelDetails,
  ModelTextureUsage,
  ModelValidationCoverage,
  TextureReference,
} from "../../types/model";
import { basisTextureLayout } from "./basis-texture";
import { parseRasterDimensions } from "./dimensions";
import { MAX_ASSET_BYTES, MAX_MODEL_BYTES } from "./resource";
import { matchesRasterSignature } from "./signatures";
import { inspectTexture, sniffTextureFormat } from "./texture";
import { validateSafeZipRelativePath } from "./zip";

export const MAX_RENDER_GLB_BYTES = 32 * 1024 * 1024;
const MAX_RENDER_ACCESSOR_BYTES = 48 * 1024 * 1024;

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

const PHYSICAL_MATERIAL_EXTENSIONS = [
  "KHR_materials_transmission",
  "KHR_materials_volume",
  "KHR_materials_sheen",
  "KHR_materials_specular",
  "KHR_materials_anisotropy",
] as const;

const SUPPORTED_CORE_EXTENSIONS = new Set([
  ...PHYSICAL_MATERIAL_EXTENSIONS,
  "KHR_mesh_quantization",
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
  binLength?: number | null | { maxUnobservedBinBytes: number };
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
  limit = MAX_MODEL_BYTES,
): ParsedModelContainer {
  if (bytes.length === 0 || bytes.length > limit) {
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
  metadata?: ParsedModelContainer,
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
  const {
    jsonBytes,
    binChunk,
    binLength = binChunk?.length ?? null,
  } = metadata ?? parseContainer(bytes, format);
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
      if (binLength !== null && typeof binLength === "object") {
        if (Math.ceil(byteLength / 4) * 4 > binLength.maxUnobservedBinBytes)
          throw new Error("GLB declared buffer exceeds available space");
      } else {
        if (binLength === null || binLength < byteLength)
          throw new Error("truncated GLB binary chunk");
        if (binChunk === null && binLength - byteLength > 3)
          throw new Error("GLB binary chunk exceeds declared buffer length");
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
    if (byteOffset > targetBufLen || byteLength > targetBufLen - byteOffset) {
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
    const matrixSide =
      acc.type === "MAT2"
        ? 2
        : acc.type === "MAT3"
          ? 3
          : acc.type === "MAT4"
            ? 4
            : 0;
    const columnBytes = compSize === undefined ? 0 : matrixSide * compSize;
    const columnStride = Math.ceil(columnBytes / 4) * 4;
    const alignment = matrixSide ? 4 : compSize;
    if (viewInfo) {
      if (accOffset > viewInfo.byteLength) {
        throw new Error("accessor offset exceeds bufferView");
      }
      if (
        alignment !== undefined &&
        compSize !== undefined &&
        (accOffset % compSize !== 0 ||
          ((viewInfo.byteOffset % alignment) + (accOffset % alignment)) %
            alignment !==
            0)
      ) {
        throw new Error("unaligned accessor byteOffset");
      }
      if (
        compSize !== undefined &&
        elemComponents !== undefined &&
        count !== undefined &&
        count > 0
      ) {
        const elementBytes = matrixSide
          ? columnStride * matrixSide
          : compSize * elemComponents;
        const lastElementBytes = matrixSide
          ? columnStride * (matrixSide - 1) + columnBytes
          : elementBytes;
        const stride = viewInfo.byteStride ?? elementBytes;
        if (stride < elementBytes) {
          throw new Error("bufferView stride smaller than element");
        }
        const available = viewInfo.byteLength - accOffset - lastElementBytes;
        if (available < 0 || count - 1 > Math.floor(available / stride)) {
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
        indBv.byteOffset % indSize !== 0 ||
        sparseCount > Math.floor((indBv.byteLength - indOff) / indSize)
      ) {
        throw new Error("sparse indices exceed bufferView length");
      }
      const valuesObj = object(sparse.values);
      const valBvIdx = nonNegSafeInt(valuesObj.bufferView);
      const valBv = views[valBvIdx];
      if (!valBv) throw new Error("invalid sparse values bufferView");
      const valOff = nonNegSafeInt(valuesObj.byteOffset, 0);
      if (
        alignment !== undefined &&
        compSize !== undefined &&
        elemComponents !== undefined
      ) {
        const elementBytes = matrixSide
          ? columnStride * matrixSide
          : compSize * elemComponents;
        const trailingPadding = matrixSide ? columnStride - columnBytes : 0;
        if (
          valOff % compSize !== 0 ||
          ((valBv.byteOffset % alignment) + (valOff % alignment)) %
            alignment !==
            0 ||
          sparseCount >
            Math.floor(
              (valBv.byteLength - valOff + trailingPadding) / elementBytes,
            )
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

  // These material extensions use only numeric properties and existing
  // local texture references. Keep admission and structural coverage aligned.
  for (const rawMaterial of materials) {
    const material = object(rawMaterial);
    if (material.extensions === undefined) continue;
    const extensions = object(material.extensions);
    for (const extension of PHYSICAL_MATERIAL_EXTENSIONS) {
      const raw = extensions[extension];
      if (raw === undefined) continue;
      if (
        !extensionsUsed.includes(extension) ||
        extensions.KHR_materials_unlit !== undefined ||
        extensions.KHR_materials_pbrSpecularGlossiness !== undefined
      )
        throw new Error("invalid physical material extension declaration");
      const properties = object(raw);
      const factor = (key: string, min = 0, max = 1) => {
        const value = properties[key];
        if (
          value !== undefined &&
          (typeof value !== "number" ||
            !Number.isFinite(value) ||
            value < min ||
            value > max)
        )
          throw new Error("invalid physical material factor");
      };
      const color = (key: string, max = 1) => {
        const value = properties[key];
        if (
          value !== undefined &&
          (!Array.isArray(value) ||
            value.length !== 3 ||
            value.some(
              (channel) =>
                typeof channel !== "number" ||
                !Number.isFinite(channel) ||
                channel < 0 ||
                channel > max,
            ))
        )
          throw new Error("invalid physical material color");
      };
      const map = (key: string) => {
        if (properties[key] === undefined) return;
        const texture = object(properties[key]);
        if (nonNegSafeInt(texture.index) >= textures.length)
          throw new Error("invalid physical material texture reference");
        if (texture.texCoord !== undefined) nonNegSafeInt(texture.texCoord);
      };
      switch (extension) {
        case "KHR_materials_transmission":
          factor("transmissionFactor");
          map("transmissionTexture");
          break;
        case "KHR_materials_volume":
          factor("thicknessFactor", 0, Infinity);
          factor("attenuationDistance", 0, Infinity);
          if (properties.attenuationDistance === 0)
            throw new Error("invalid attenuation distance");
          color("attenuationColor");
          map("thicknessTexture");
          break;
        case "KHR_materials_sheen":
          color("sheenColorFactor");
          factor("sheenRoughnessFactor");
          map("sheenColorTexture");
          map("sheenRoughnessTexture");
          break;
        case "KHR_materials_specular":
          factor("specularFactor");
          color("specularColorFactor", Infinity);
          map("specularTexture");
          map("specularColorTexture");
          break;
        case "KHR_materials_anisotropy":
          factor("anisotropyStrength");
          factor("anisotropyRotation", -Infinity, Infinity);
          map("anisotropyTexture");
          break;
      }
    }
  }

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
  imageIndex?: number,
): ExtractedModelTextureFile[] {
  return extractModelTextures(
    validateModelStructure(bytes, format),
    imageIndex,
  );
}

function extractModelTextures(
  parsed: ParsedModel,
  imageIndex?: number,
): ExtractedModelTextureFile[] {
  const results: ExtractedModelTextureFile[] = [];
  for (let i = 0; i < Math.min(parsed.images.length, 64); i++) {
    if (imageIndex !== undefined && i !== imageIndex) continue;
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

type ParsedModel = ReturnType<typeof validateModelStructure>;

function vertexBounds(value: unknown): number[] | null {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every(
      (component) =>
        typeof component === "number" && Number.isFinite(component),
    )
  )
    return null;
  return value;
}

function geometrySummary(parsed: ParsedModel): GeometrySummary {
  let primitives = 0;
  let vertices = 0;
  let triangles = 0;
  let incompleteVertices = false;
  let incompleteTriangles = false;
  let incompleteBounds = false;
  const modes = new Set<number>();
  const indexTypes = new Set<string>();
  const bounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  const meshopt = parsed.extensionsUsed.includes("EXT_meshopt_compression");
  for (const item of collection(parsed.model.meshes)) {
    for (const raw of collection(object(item).primitives)) {
      primitives += 1;
      const primitive = object(raw);
      const mode = primitive.mode ?? 4;
      if (
        typeof mode === "number" &&
        Number.isInteger(mode) &&
        mode >= 0 &&
        mode <= 6
      )
        modes.add(mode);
      else incompleteTriangles = true;
      const attrs =
        primitive.attributes === undefined ? {} : object(primitive.attributes);
      const position = Number.isInteger(attrs.POSITION)
        ? object(parsed.accessors[attrs.POSITION as number])
        : {};
      const indexed = typeof primitive.indices === "number";
      const index = indexed
        ? object(parsed.accessors[primitive.indices as number])
        : null;
      if (index?.componentType === 5121) indexTypes.add("UNSIGNED_BYTE");
      if (index?.componentType === 5123) indexTypes.add("UNSIGNED_SHORT");
      if (index?.componentType === 5125) indexTypes.add("UNSIGNED_INT");
      const compressed =
        meshopt ||
        (primitive.extensions !== undefined &&
          Object.hasOwn(
            object(primitive.extensions),
            "KHR_draco_mesh_compression",
          ));
      const count =
        position.type === "VEC3" && typeof position.count === "number"
          ? position.count
          : null;
      if (compressed || count === null || count < 1) incompleteVertices = true;
      else vertices += count;
      if (mode === 4 || mode === 5 || mode === 6) {
        const elements = indexed ? index?.count : count;
        if (
          compressed ||
          typeof elements !== "number" ||
          elements < 3 ||
          (mode === 4 && elements % 3 !== 0)
        )
          incompleteTriangles = true;
        else triangles += mode === 4 ? elements / 3 : elements - 2;
      }
      const min = vertexBounds(position.min);
      const max = vertexBounds(position.max);
      if (
        compressed ||
        !min ||
        !max ||
        min.some((value, axis) => value > (max[axis] ?? -Infinity))
      )
        incompleteBounds = true;
      else
        for (const axis of [0, 1, 2]) {
          bounds.min[axis] = Math.min(
            bounds.min[axis] ?? Infinity,
            min[axis] ?? Infinity,
          );
          bounds.max[axis] = Math.max(
            bounds.max[axis] ?? -Infinity,
            max[axis] ?? -Infinity,
          );
        }
    }
  }
  return {
    primitives,
    vertices:
      !incompleteVertices && Number.isSafeInteger(vertices) ? vertices : null,
    triangles:
      !incompleteTriangles && Number.isSafeInteger(triangles)
        ? triangles
        : null,
    modes: [...modes].sort((a, b) => a - b),
    indexTypes: [...indexTypes].sort(),
    sparse: parsed.accessors.some(
      (accessor) => object(accessor).sparse !== undefined,
    ),
    bounds: primitives > 0 && !incompleteBounds ? bounds : null,
  };
}

function modelCoverage(
  dependencies: ModelDependency[],
  extensions: string[],
): Pick<ModelDetails, "validationCoverage" | "packageReady"> {
  const unsupported = extensions.some(
    (ext) => !SUPPORTED_CORE_EXTENSIONS.has(ext),
  );
  const incomplete = dependencies.some(
    ({ status }) =>
      status === "missing" ||
      status === "ambiguous" ||
      status === "invalid_uri",
  );
  const validationCoverage: ModelValidationCoverage = unsupported
    ? "unsupported_extension"
    : incomplete
      ? "incomplete_dependencies"
      : "structural";
  const paths = new Set<string>();
  const packageReady =
    validationCoverage === "structural" &&
    dependencies.every((dep) => {
      if (dep.status !== "validated" && dep.status !== "present") return false;
      if (dep.sourceKind !== "external") return true;
      const path = dep.safeRelativePath?.toLowerCase();
      if (!path || paths.has(path)) return false;
      paths.add(path);
      return true;
    });
  return { validationCoverage, packageReady };
}

export function resolveInspectedModel(
  details: ModelDetails,
  requests: DependencyResolutionRequest[],
  resolve: DependencyResolver,
): ModelDetails {
  const results = new Map(
    requests.map((request) => [
      `${request.role}:${request.index}`,
      resolve(request),
    ]),
  );
  const dependencies = details.dependencies.map((dep) => {
    const result = results.get(dep.id);
    if (!result) return dep;
    return {
      ...dep,
      status: result.status,
      matchedAsset: result.matchedAsset,
      byteLength:
        dep.role === "image" ? (result.byteLength ?? null) : dep.byteLength,
    };
  });
  const references = details.references.map((reference) => {
    const result = results.get(`image:${reference.index}`);
    return result
      ? { ...reference, matchedAsset: result.matchedAsset }
      : reference;
  });
  return {
    ...details,
    references,
    dependencies,
    ...modelCoverage(dependencies, details.extensionsRequired),
  };
}

// Only primitive-assigned material slots are evidence. Keep the metadata bounded.
function materialTextureUsages(parsed: ParsedModel): ModelTextureUsage[] {
  const results: ModelTextureUsage[] = [];
  const used = new Set<number>();
  for (const mesh of collection(parsed.model.meshes)) {
    for (const primitive of collection(object(mesh).primitives)) {
      const index = object(primitive).material;
      if (typeof index === "number") used.add(index);
    }
  }
  const materials = collection(parsed.model.materials);
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const extensionSlots = {
    KHR_materials_clearcoat: [
      ["clearcoatTexture", "Clearcoat", "linear"],
      ["clearcoatRoughnessTexture", "Clearcoat Roughness", "linear"],
      ["clearcoatNormalTexture", "Clearcoat Normal", "linear"],
    ],
    KHR_materials_transmission: [
      ["transmissionTexture", "Transmission", "linear"],
    ],
    KHR_materials_volume: [["thicknessTexture", "Thickness", "linear"]],
    KHR_materials_sheen: [
      ["sheenColorTexture", "Sheen Color", "srgb"],
      ["sheenRoughnessTexture", "Sheen Roughness", "linear"],
    ],
    KHR_materials_specular: [
      ["specularTexture", "Specular", "linear"],
      ["specularColorTexture", "Specular Color", "srgb"],
    ],
    KHR_materials_anisotropy: [["anisotropyTexture", "Anisotropy", "linear"]],
    KHR_materials_pbrSpecularGlossiness: [
      ["diffuseTexture", "Diffuse", "srgb"],
      ["specularGlossinessTexture", "Specular / Glossiness", "srgb"],
    ],
  } as const;
  for (const materialIndex of used) {
    const material = record(materials[materialIndex]);
    const pbr = record(material.pbrMetallicRoughness);
    const extensions = record(material.extensions);
    const slots: [unknown, string, "srgb" | "linear"][] = [
      [pbr.baseColorTexture, "Base Color", "srgb"],
      [pbr.metallicRoughnessTexture, "Metallic / Roughness", "linear"],
      [material.normalTexture, "Normal", "linear"],
      [material.occlusionTexture, "Occlusion", "linear"],
      [material.emissiveTexture, "Emissive", "srgb"],
    ];
    for (const [extension, mappings] of Object.entries(extensionSlots)) {
      if (!parsed.extensionsUsed.includes(extension)) continue;
      for (const [slot, role, space] of mappings)
        slots.push([record(extensions[extension])[slot], role, space]);
    }
    for (const [slot, role, expectedColorSpace] of slots) {
      const index = record(slot).index;
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0
      )
        continue;
      const texture = record(parsed.textures[index]);
      const texExtensions = record(texture.extensions);
      const sources = new Set([texture.source]);
      for (const extension of ["EXT_texture_webp", "KHR_texture_basisu"])
        if (parsed.extensionsUsed.includes(extension))
          sources.add(record(texExtensions[extension]).source);
      for (const imageIndex of sources) {
        if (
          typeof imageIndex !== "number" ||
          !Number.isSafeInteger(imageIndex) ||
          imageIndex < 0 ||
          imageIndex >= Math.min(parsed.images.length, 100)
        )
          continue;
        results.push({
          imageIndex,
          materialIndex,
          materialName:
            typeof material.name === "string" ? material.name.slice(0, 80) : "",
          role,
          expectedColorSpace,
        });
        if (results.length >= 128) return results;
      }
    }
  }
  return results;
}

export function inspectModel(
  bytes: Uint8Array,
  format: ModelFormat,
  matchOrOptions?:
    | ((uri: string) => string | null)
    | { resolveDependency?: DependencyResolver },
  metadataBinLength?: number | null | { maxUnobservedBinBytes: number },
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

  const metadataOnly = metadataBinLength !== undefined;
  const parsed = validateModelStructure(
    bytes,
    format,
    metadataOnly
      ? {
          jsonBytes: bytes,
          binChunk: null,
          binLength: metadataBinLength,
        }
      : undefined,
  );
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
        status: parsed.bufferBytesByIndex[index]
          ? "validated"
          : metadataOnly && index === 0 && metadataBinLength !== null
            ? "present"
            : "missing",
      });
      return {
        index,
        byteLength,
        kind: "embedded",
        name: "",
      };
    });

  const extractedByImageIndex = new Map<number, ExtractedModelTextureFile>();
  for (const extracted of metadataOnly
    ? []
    : extractEmbeddedModelTextures(bytes, format)) {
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
    notes.push("Draco mesh compression declared");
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

  const prefixOnly =
    metadataBinLength !== null && typeof metadataBinLength === "object";
  const checksPerformed = [
    prefixOnly
      ? "GLB header and JSON prefix"
      : format === "glb"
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
    geometry: geometrySummary(parsed),
    skins: collection(parsed.model.skins).length,
    joints: collection(parsed.model.skins).reduce<number>(
      (count, skin) => count + collection(object(skin).joints).length,
      0,
    ),
    declaredBufferBytes: buffers.reduce(
      (total, buffer) => total + buffer.byteLength,
      0,
    ),
    bufferCount: parsed.rawBuffers.length,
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
    ...(metadataOnly
      ? {
          validationCoverage: prefixOnly ? "prefix_only" : "metadata_only",
          packageReady: false,
        }
      : modelCoverage(dependencies, parsed.extensionsRequired)),
    checksPerformed,
    dependencies,
    embeddedTextures,
    textureUsages: materialTextureUsages(parsed),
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

export type RenderAdmission =
  | {
      allowed: true;
      meshopt?: true;
      draco?: Record<number, DracoPrimitive>;
      basis?: { maxPixels: number };
    }
  | {
      allowed: false;
      reason: "budget" | "dependencies" | "extensions" | "structure";
    };

const VIEWER_EXTENSIONS = new Set([
  ...PHYSICAL_MATERIAL_EXTENSIONS,
  "KHR_mesh_quantization",
  "EXT_texture_webp",
  "KHR_draco_mesh_compression",
  "KHR_texture_basisu",
  "KHR_materials_unlit",
  "KHR_texture_transform",
  "KHR_materials_clearcoat",
  "KHR_materials_emissive_strength",
  "KHR_materials_ior",
  "EXT_meshopt_compression",
]);

export const DRACO_ATTRIBUTES: Readonly<Record<string, string>> = {
  POSITION: "position",
  NORMAL: "normal",
  TANGENT: "tangent",
  TEXCOORD_0: "uv",
  TEXCOORD_1: "uv1",
  TEXCOORD_2: "uv2",
  TEXCOORD_3: "uv3",
  COLOR_0: "color",
  WEIGHTS_0: "skinWeight",
  JOINTS_0: "skinIndex",
};

function modelDracoPlans(parsed: ParsedModel, counts: number[]) {
  const plans: Record<number, DracoPrimitive> = {};
  let jobs = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  const extension = "KHR_draco_mesh_compression";
  const declared = [
    ...parsed.extensionsUsed,
    ...parsed.extensionsRequired,
  ].includes(extension);
  for (const mesh of collection(parsed.model.meshes)) {
    for (const value of collection(object(mesh).primitives)) {
      const primitive = object(value);
      if (primitive.extensions === undefined) continue;
      const compressed = object(primitive.extensions)[extension];
      if (compressed === undefined) continue;
      const definition = object(compressed);
      const index = nonNegSafeInt(definition.bufferView);
      const bufferView = parsed.views[index];
      const storage =
        bufferView && parsed.bufferBytesByIndex[bufferView.buffer];
      const sourceView = collection(parsed.model.bufferViews)[index];
      if (
        !declared ||
        !bufferView ||
        !storage ||
        !sourceView ||
        plans[index] ||
        object(sourceView).extensions !== undefined ||
        (primitive.mode ?? 4) !== 4 ||
        typeof primitive.indices !== "number" ||
        ++jobs > 64 ||
        bufferView.byteLength > MAX_ASSET_BYTES
      )
        throw new Error("unsupported Draco primitive");
      const bytes = storage.subarray(
        bufferView.byteOffset,
        bufferView.byteOffset + bufferView.byteLength,
      );
      if (
        bytes.length < 11 ||
        [68, 82, 65, 67, 79].some((byte, i) => bytes[i] !== byte)
      )
        throw new Error("invalid Draco signature");
      inputBytes += bytes.length;
      const attributes = object(primitive.attributes);
      const vertices = counts[nonNegSafeInt(attributes.POSITION)] ?? 0;
      const indices = counts[primitive.indices] ?? 0;
      if (
        !vertices ||
        !indices ||
        indices % 3 ||
        object(parsed.accessors[primitive.indices]).bufferView !== undefined
      )
        throw new Error("invalid Draco accessors");
      outputBytes += indices * 4;
      const bindings = Object.entries(object(definition.attributes));
      if (
        bindings.length !== Object.keys(attributes).length ||
        bindings.length > 16
      )
        throw new Error("unsupported Draco attributes");
      const mapped = bindings.map(([semantic, value]) => {
        const attributeIndex = nonNegSafeInt(attributes[semantic]);
        const accessor = object(parsed.accessors[attributeIndex]);
        const id = nonNegSafeInt(value);
        const components = TYPE_COMPONENT_COUNTS[String(accessor.type)] ?? 0;
        const componentType = Number(accessor.componentType);
        const width = COMPONENT_BYTE_SIZES[componentType] ?? 0;
        if (
          !Object.hasOwn(DRACO_ATTRIBUTES, semantic) ||
          id > 65535 ||
          !components ||
          components > 4 ||
          !width ||
          counts[attributeIndex] !== vertices ||
          accessor.sparse !== undefined ||
          accessor.bufferView !== undefined
        )
          throw new Error("invalid Draco attribute");
        outputBytes += vertices * components * Math.max(4, width);
        return {
          name: DRACO_ATTRIBUTES[semantic] ?? "",
          id,
          components,
          componentType,
        };
      });
      if (new Set(mapped.map(({ id }) => id)).size !== mapped.length)
        throw new Error("ambiguous Draco attribute IDs");
      plans[index] = { points: vertices, indices, attributes: mapped };
    }
  }
  return { plans, jobs, inputBytes, outputBytes };
}

export function modelRenderAdmission(
  bytes: Uint8Array,
  format: ModelFormat,
  thumbnail = false,
): RenderAdmission {
  const limit = thumbnail
    ? MAX_ASSET_BYTES
    : format === "glb"
      ? MAX_RENDER_GLB_BYTES
      : MAX_MODEL_BYTES;
  if (bytes.length > limit) return { allowed: false, reason: "budget" };
  const container = parseContainer(bytes, format, limit);
  if (container.jsonBytes.length > 2 * 1024 * 1024)
    return { allowed: false, reason: "budget" };
  const parsed = validateModelStructure(bytes, format, container);
  const { model } = parsed;
  if (
    [...parsed.extensionsUsed, ...parsed.extensionsRequired].some(
      (ext) => !VIEWER_EXTENSIONS.has(ext),
    )
  )
    return { allowed: false, reason: "extensions" };
  // Some loaders recognize undeclared extension objects. Validate the tree
  // that will actually reach the renderer, including unused scenes.
  const stack: Array<{ value: unknown; depth: number }> = [
    { value: model, depth: 0 },
  ];
  let visited = 0;
  while (stack.length) {
    const item = stack.pop();
    if (!item) break;
    const { value, depth } = item;
    if (++visited > 180_000 || depth > 48 || stack.length > 180_000)
      return { allowed: false, reason: "budget" };
    if (typeof value !== "object" || value === null) continue;
    for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key))
        return { allowed: false, reason: "structure" };
      if (
        key === "extensions" &&
        Object.keys(object(child)).some((ext) => !VIEWER_EXTENSIONS.has(ext))
      )
        return { allowed: false, reason: "extensions" };
      stack.push({ value: child, depth: depth + 1 });
    }
  }

  if (
    format === "glb" &&
    [...parsed.rawBuffers, ...parsed.images].some(
      (entry) => object(entry).uri !== undefined,
    )
  )
    return { allowed: false, reason: "dependencies" };
  if (
    parsed.rawBuffers.some((buffer, index) => {
      const uri = object(buffer).uri;
      return (
        !parsed.bufferBytesByIndex[index] ||
        (uri !== undefined &&
          (typeof uri !== "string" ||
            !/^data:(?:application\/octet-stream|application\/gltf-buffer);base64,/i.test(
              uri,
            )))
      );
    })
  )
    return { allowed: false, reason: "dependencies" };

  if (
    parsed.images.length > 16 ||
    parsed.images.some((image) => {
      const item = object(image);
      return (
        item.uri !== undefined &&
        (typeof item.uri !== "string" ||
          !/^data:image\/(?:png|jpeg|webp);base64,/i.test(item.uri))
      );
    })
  )
    return { allowed: false, reason: "dependencies" };
  const imageSourceBytes = parsed.images.reduce<number>((sum, image) => {
    const { bufferView, uri } = object(image);
    if (typeof bufferView === "number")
      return sum + (parsed.views[bufferView]?.byteLength ?? 0);
    return (
      sum + (typeof uri === "string" ? Math.ceil((uri.length * 3) / 4) : 0)
    );
  }, 0);
  if (imageSourceBytes > (thumbnail ? MAX_ASSET_BYTES : MAX_MODEL_BYTES))
    return { allowed: false, reason: "budget" };

  let meshoptBytes = 0;
  const viewDefinitions = collection(model.bufferViews);
  for (let index = 0; index < viewDefinitions.length; index++) {
    const definition = object(viewDefinitions[index]);
    if (definition.extensions === undefined) continue;
    const compressed = object(definition.extensions).EXT_meshopt_compression;
    if (compressed === undefined) continue;
    if (parsed.images.some((image) => object(image).bufferView === index))
      return { allowed: false, reason: "structure" };
    if (
      !parsed.extensionsUsed.includes("EXT_meshopt_compression") &&
      !parsed.extensionsRequired.includes("EXT_meshopt_compression")
    )
      return { allowed: false, reason: "extensions" };
    const view = parsed.views[index];
    const entry = object(compressed);
    const offset = nonNegSafeInt(entry.byteOffset, 0);
    const length = nonNegSafeInt(entry.byteLength);
    const count = nonNegSafeInt(entry.count);
    const stride = nonNegSafeInt(entry.byteStride);
    const bytes = parsed.bufferBytesByIndex[nonNegSafeInt(entry.buffer)];
    const mode = entry.mode;
    if (
      !view ||
      !bytes ||
      !length ||
      !count ||
      !stride ||
      offset > bytes.length ||
      length > bytes.length - offset ||
      stride > 256 ||
      count > 1_000_000 ||
      count * stride !== view.byteLength ||
      (view.byteStride !== undefined && view.byteStride !== stride) ||
      (entry.filter !== undefined && entry.filter !== "NONE") ||
      (mode === "ATTRIBUTES"
        ? stride % 4 !== 0
        : !["TRIANGLES", "INDICES"].includes(String(mode)) ||
          (stride !== 2 && stride !== 4) ||
          (mode === "TRIANGLES" && count % 3 !== 0))
    )
      return { allowed: false, reason: "structure" };
    meshoptBytes += view.byteLength + length;
    if (meshoptBytes > 8 * 1024 * 1024)
      return { allowed: false, reason: "budget" };
  }
  const images = extractModelTextures(parsed);
  for (const texture of collection(model.textures)) {
    const definition = object(texture);
    if (definition.extensions === undefined) continue;
    const extensions = object(definition.extensions);
    const webp = extensions.EXT_texture_webp;
    if (webp === undefined) continue;
    const source = object(webp).source;
    if (
      ![...parsed.extensionsUsed, ...parsed.extensionsRequired].includes(
        "EXT_texture_webp",
      ) ||
      typeof source !== "number" ||
      !images.some((image) => image.index === source && image.format === "webp")
    )
      return { allowed: false, reason: "structure" };
  }
  let pixels = 0;
  let basis = false;
  // Explicit raster previews may use a larger bounded allocation. Keep
  // automatic and compressed/mixed texture budgets unchanged.
  const maxBasisPixels = thumbnail ? 4_000_000 : 16_000_000;
  const maxTexturePixels = thumbnail ? 4_000_000 : 24_000_000;
  for (const image of images) {
    const definition = object(parsed.images[image.index]);
    const declaredType =
      definition.mimeType ??
      (typeof definition.uri === "string"
        ? definition.uri.slice(5).split(";", 1)[0]
        : null);
    if (image.format === "ktx2") {
      if (
        declaredType !== "image/ktx2" ||
        definition.uri !== undefined ||
        !parsed.imageExtensions
          .get(image.index)
          ?.includes("KHR_texture_basisu") ||
        ![...parsed.extensionsUsed, ...parsed.extensionsRequired].includes(
          "KHR_texture_basisu",
        )
      )
        return { allowed: false, reason: "structure" };
      try {
        const layout = basisTextureLayout(image.bytes, maxBasisPixels - pixels);
        // Include the full mip pyramid if the sampler needs generated mips.
        pixels += Math.max(
          layout.pixels,
          Math.ceil((layout.width * layout.height * 4) / 3),
        );
      } catch {
        return { allowed: false, reason: "structure" };
      }
      basis = true;
      continue;
    }
    if (
      !["png", "jpeg", "webp"].includes(image.format) ||
      declaredType !== image.mimeType ||
      !image.width ||
      !image.height
    )
      return { allowed: false, reason: "structure" };
    if (image.width > 4096 || image.height > 4096)
      return { allowed: false, reason: "budget" };
    pixels += image.width * image.height;
  }
  if (images.length !== parsed.images.length)
    return { allowed: false, reason: "dependencies" };
  if (pixels > (basis ? maxBasisPixels : maxTexturePixels))
    return { allowed: false, reason: "budget" };

  const nodes = collection(model.nodes);
  const meshes = collection(model.meshes);
  const scenes = collection(model.scenes);
  const animations = collection(model.animations);
  const skins = collection(model.skins);
  if (
    nodes.length > (thumbnail ? 512 : 2048) ||
    meshes.length > 512 ||
    scenes.length === 0 ||
    scenes.length > 12 ||
    animations.length > 32 ||
    animations.reduce<number>(
      (total, entry) => total + collection(object(entry).channels).length,
      0,
    ) > 1024 ||
    skins.length > 32 ||
    skins.some((skin) => collection(object(skin).joints).length > 128)
  )
    return { allowed: false, reason: "budget" };

  const counts = parsed.accessors.map((accessor) =>
    nonNegSafeInt(object(accessor).count, 0),
  );
  const accessorBytes = parsed.accessors.reduce<number>(
    (total, entry, index) => {
      const accessor = object(entry);
      const count = counts[index] ?? 0;
      const components = TYPE_COMPONENT_COUNTS[String(accessor.type)] ?? 0;
      const width = COMPONENT_BYTE_SIZES[Number(accessor.componentType)] ?? 0;
      // Three.js can expand sparse and normalized data into new typed arrays.
      return total + count * components * Math.max(width, 4);
    },
    0,
  );
  if (
    accessorBytes > (thumbnail ? 12 * 1024 * 1024 : MAX_RENDER_ACCESSOR_BYTES)
  )
    return { allowed: false, reason: "budget" };
  if (
    counts.some((count) => count > 1_000_000) ||
    counts.reduce((sum, count) => sum + count, 0) > 4_000_000
  )
    return { allowed: false, reason: "budget" };

  let draco: ReturnType<typeof modelDracoPlans>;
  try {
    draco = modelDracoPlans(parsed, counts);
  } catch {
    return { allowed: false, reason: "structure" };
  }
  if (
    !draco.jobs &&
    [...parsed.extensionsUsed, ...parsed.extensionsRequired].includes(
      "KHR_draco_mesh_compression",
    )
  )
    return { allowed: false, reason: "extensions" };
  if (
    draco.inputBytes > (thumbnail ? MAX_ASSET_BYTES : MAX_MODEL_BYTES) ||
    draco.outputBytes >
      (thumbnail ? 12 * 1024 * 1024 : MAX_RENDER_ACCESSOR_BYTES)
  )
    return { allowed: false, reason: "budget" };

  const parents = new Map<number, number>();
  const roots = new Set<number>();
  let distinctVertices = 0;
  let drawCalls = 0;
  for (const [index, raw] of nodes.entries()) {
    const node = object(raw);
    for (const child of collection(node.children)) {
      if (
        typeof child !== "number" ||
        !Number.isInteger(child) ||
        child < 0 ||
        child >= nodes.length ||
        parents.has(child)
      )
        return { allowed: false, reason: "structure" };
      parents.set(child, index);
    }
    if (node.mesh === undefined) continue;
    const mesh = meshes[nonNegSafeInt(node.mesh)];
    if (!mesh) return { allowed: false, reason: "structure" };
    for (const entry of collection(object(mesh).primitives)) {
      drawCalls++;
      const primitive = object(entry);
      const position = object(primitive.attributes).POSITION;
      if (typeof position !== "number")
        return { allowed: false, reason: "structure" };
      const index =
        typeof primitive.indices === "number" ? primitive.indices : position;
      distinctVertices += counts[index] ?? 0;
      if (
        drawCalls > (thumbnail ? 256 : 1024) ||
        distinctVertices > (thumbnail ? 500_000 : 3_000_000)
      )
        return { allowed: false, reason: "budget" };
    }
  }
  for (const scene of scenes) {
    for (const root of collection(object(scene).nodes)) {
      if (
        typeof root !== "number" ||
        !Number.isInteger(root) ||
        root < 0 ||
        root >= nodes.length ||
        parents.has(root) ||
        roots.has(root)
      )
        return { allowed: false, reason: "structure" };
      roots.add(root);
    }
  }
  for (let index = 0; index < nodes.length; index++) {
    let parent = parents.get(index);
    for (let depth = 0; parent !== undefined; depth++) {
      if (parent === index) return { allowed: false, reason: "structure" };
      if (depth >= 48) return { allowed: false, reason: "budget" };
      parent = parents.get(parent);
    }
  }
  return {
    allowed: true,
    ...(meshoptBytes ? { meshopt: true } : {}),
    ...(draco.jobs ? { draco: draco.plans } : {}),
    ...(basis ? { basis: { maxPixels: maxBasisPixels } } : {}),
  };
}
