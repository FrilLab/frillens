import type { AssetFormat, ModelFormat } from "../../types/asset";
import type { ModelDetails, TextureReference } from "../../types/model";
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

export function inspectModel(
  bytes: Uint8Array,
  format: ModelFormat,
  match: (uri: string) => string | null = () => null,
): ModelDetails {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    jsonBytes(bytes, format),
  );
  const model = object(JSON.parse(text));
  if (object(model.asset).version !== "2.0") {
    throw new Error("unsupported glTF version");
  }
  const images = collection(model.images);
  const textures = collection(model.textures);
  const views = collection(model.bufferViews);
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
  return {
    scenes: collection(model.scenes).length,
    nodes: collection(model.nodes).length,
    meshes: collection(model.meshes).length,
    materials: collection(model.materials).length,
    textures: textures.length,
    images: images.length,
    animations: collection(model.animations).length,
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
