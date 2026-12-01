import type { AssetFormat, ModelFormat } from "../../types/asset";
import type {
  BufferReference,
  ModelDetails,
  TextureReference,
} from "../../types/model";
import { MAX_ASSET_BYTES } from "./resource";

export function isModelFormat(format: AssetFormat): format is ModelFormat {
  return format === "glb" || format === "gltf";
}

export function modelFormat(mime: string): ModelFormat | null {
  if (mime === "model/gltf-binary") return "glb";
  if (mime === "model/gltf+json") return "gltf";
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

function jsonBytes(bytes: Uint8Array, format: ModelFormat): Uint8Array {
  if (bytes.length === 0 || bytes.length > MAX_ASSET_BYTES) {
    throw new Error("invalid model size");
  }
  if (format === "gltf") return bytes;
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
  let json: Uint8Array | null = null;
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
      json = bytes.subarray(start, end);
    } else if (type === 0x4e4f534a) {
      throw new Error("duplicate JSON chunk");
    }
    offset = end;
  }
  if (!json) throw new Error("missing model JSON");
  return json;
}

function safeReferenceName(value: string): string {
  const leaf = value.split(/[?#]/, 1)[0]?.split("/").pop() ?? "";
  return leaf.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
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

export function inspectModel(
  bytes: Uint8Array,
  format: ModelFormat,
  match: (uri: string) => string | null = () => null,
): ModelDetails {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    jsonBytes(bytes, format),
  );
  const model = object(JSON.parse(text));
  const assetInfo = object(model.asset);
  if (assetInfo.version !== "2.0") {
    throw new Error("unsupported glTF version");
  }
  const generator =
    typeof assetInfo.generator === "string" && assetInfo.generator.trim()
      ? assetInfo.generator
          .trim()
          .replace(/[^\x20-\x7E]/g, " ")
          .slice(0, 120)
      : null;

  const images = collection(model.images);
  const textures = collection(model.textures);
  const rawBuffers = collection(model.buffers);
  const views = collection(model.bufferViews);
  const accessors = collection(model.accessors);

  const buffers: BufferReference[] = rawBuffers
    .slice(0, 100)
    .map((raw, index) => {
      const buffer = object(raw);
      const byteLength = buffer.byteLength;
      if (
        typeof byteLength !== "number" ||
        !Number.isSafeInteger(byteLength) ||
        byteLength < 0
      ) {
        throw new Error("invalid buffer byteLength");
      }
      if (typeof buffer.uri === "string" && !buffer.uri.startsWith("data:")) {
        return {
          index,
          byteLength,
          kind: "external",
          name: safeReferenceName(buffer.uri),
        };
      }
      return {
        index,
        byteLength,
        kind: "embedded",
        name: "",
      };
    });

  for (const rawView of views) {
    const bv = object(rawView);
    if (
      typeof bv.buffer !== "number" ||
      !Number.isInteger(bv.buffer) ||
      bv.buffer < 0 ||
      bv.buffer >= rawBuffers.length
    ) {
      throw new Error("invalid bufferView buffer reference");
    }
  }

  const accessorTypes = new Set<string>();
  for (const rawAcc of accessors) {
    const acc = object(rawAcc);
    if (
      acc.bufferView !== undefined &&
      (typeof acc.bufferView !== "number" ||
        !Number.isInteger(acc.bufferView) ||
        acc.bufferView < 0 ||
        acc.bufferView >= views.length)
    ) {
      throw new Error("invalid accessor bufferView reference");
    }
    if (
      typeof acc.type === "string" &&
      /^(SCALAR|VEC[234]|MAT[234])$/.test(acc.type)
    ) {
      accessorTypes.add(acc.type);
    }
  }

  for (const texture of textures) {
    const item = object(texture);
    if (
      item.source !== undefined &&
      (typeof item.source !== "number" ||
        !Number.isInteger(item.source) ||
        item.source < 0 ||
        item.source >= images.length)
    ) {
      throw new Error("invalid texture reference");
    }
  }
  const references: TextureReference[] = images
    .slice(0, 100)
    .map((raw, index) => {
      const image = object(raw);
      if (image.bufferView !== undefined) {
        if (
          typeof image.bufferView !== "number" ||
          !Number.isInteger(image.bufferView) ||
          image.bufferView < 0 ||
          image.bufferView >= views.length
        ) {
          throw new Error("invalid image buffer reference");
        }
        return { index, kind: "embedded", name: "", matchedAsset: null };
      }
      if (typeof image.uri === "string") {
        if (image.uri.startsWith("data:")) {
          return { index, kind: "embedded", name: "", matchedAsset: null };
        }
        if (image.uri.length <= 8192) {
          return {
            index,
            kind: "external",
            name: safeReferenceName(image.uri),
            matchedAsset: match(image.uri),
          };
        }
      }
      return { index, kind: "unknown", name: "", matchedAsset: null };
    });

  const extensionsUsed = safeIdentifierList(model.extensionsUsed);
  const extensionsRequired = safeIdentifierList(model.extensionsRequired);
  const notes: string[] = [];
  if (extensionsUsed.includes("KHR_draco_mesh_compression")) {
    notes.push("Draco mesh compression declared (metadata only)");
  }
  if (extensionsUsed.includes("EXT_meshopt_compression")) {
    notes.push("Meshopt compression declared (metadata only)");
  }
  if (extensionsUsed.includes("KHR_texture_basisu")) {
    notes.push("KTX2/BasisU texture extension declared");
  }
  if (buffers.some((b) => b.kind === "external")) {
    notes.push("External buffer URIs are listed as metadata and not fetched");
  }

  return {
    version: assetInfo.version,
    generator,
    scenes: collection(model.scenes).length,
    nodes: collection(model.nodes).length,
    meshes: collection(model.meshes).length,
    materials: collection(model.materials).length,
    textures: textures.length,
    images: images.length,
    animations: collection(model.animations).length,
    bufferViews: views.length,
    accessors: accessors.length,
    accessorTypes: [...accessorTypes],
    buffers,
    extensionsUsed,
    extensionsRequired,
    notes,
    references,
  };
}

export function createModelBlob(
  content: string,
  encoding: string,
  format: ModelFormat,
): Blob {
  let bytes: Uint8Array<ArrayBuffer>;
  if (encoding === "base64") {
    if (content.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4) {
      throw new Error("oversize");
    }
    bytes = Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
  } else if (encoding === "" && format === "gltf") {
    if (content.length > MAX_ASSET_BYTES) throw new Error("oversize");
    bytes = new TextEncoder().encode(content);
  } else {
    throw new Error("unsupported encoding");
  }
  inspectModel(bytes, format);
  return new Blob([bytes], {
    type: format === "glb" ? "model/gltf-binary" : "model/gltf+json",
  });
}
