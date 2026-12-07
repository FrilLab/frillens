import type { AssetFormat } from "../../types/asset";
import type { GeometrySummary, ModelTextureUsage } from "../../types/model";
import {
  collection,
  detectImagePayload,
  EXT_BY_IMAGE_FORMAT,
  object,
  parseDataUriBytes,
  safeReferenceName,
} from "./model-container";
import { MAX_TEXTURE_BUFFER_BYTES } from "./resource";

export interface ExtractedModelTextureFile {
  index: number;
  name: string;
  format: AssetFormat;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
  width?: number;
  height?: number;
}

export interface ParsedModelView {
  model: Record<string, unknown>;
  images: unknown[];
  textures: unknown[];
  accessors: unknown[];
  views: Array<{ buffer: number; byteOffset: number; byteLength: number }>;
  bufferBytesByIndex: Array<Uint8Array | null>;
  extensionsUsed: string[];
}

export function extractModelTextures(
  parsed: ParsedModelView,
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
        if (bv.byteLength > 0 && bv.byteLength <= MAX_TEXTURE_BUFFER_BYTES) {
          const copy = new Uint8Array(bv.byteLength);
          copy.set(
            backing.subarray(bv.byteOffset, bv.byteOffset + bv.byteLength),
          );
          slice = copy;
        }
      }
    } else if (typeof image.uri === "string" && image.uri.startsWith("data:")) {
      const parsedUri = parseDataUriBytes(image.uri, MAX_TEXTURE_BUFFER_BYTES);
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

export function vertexBounds(value: unknown): number[] | null {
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

export function geometrySummary(parsed: ParsedModelView): GeometrySummary {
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

// Only primitive-assigned material slots are evidence. Keep the metadata bounded.
export function materialTextureUsages(
  parsed: ParsedModelView,
): ModelTextureUsage[] {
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
